//! Verifies a group's signatures on worker threads ahead of its serial
//! execution.
//!
//! The runtime predicts what each mutation's `verifySignature` passes to
//! ecrecover (0x01) and P256VERIFY (0x100), and `prefetch` queues those
//! checks for the workers. revm reaches both through the global `Crypto`
//! provider, which this module replaces with one that first looks up the
//! exact arguments it was called with. Everything else in the precompiles,
//! gas included, runs as before, and a lookup that finds nothing runs the
//! default crypto. So a wrong prediction is only a miss, and no result or
//! gas depends on what the cache holds.
//!
//! The cache maps pure functions' arguments to their results, so it stays
//! valid when the EVM's state rewinds. It is shared by every harness in the
//! process. An entry is removed when it is used, and the oldest entries are
//! dropped past `CAPACITY`, so predictions that never execute age out.

use std::{
    collections::{HashMap, VecDeque},
    sync::{
        atomic::{AtomicU64, Ordering},
        mpsc, Condvar, Mutex, MutexGuard, OnceLock,
    },
    thread,
};

use revm::primitives::{keccak256, Bytes, B256, U256};
use revm_precompile::{install_crypto, Crypto, DefaultCrypto, PrecompileHalt};
use serde::{Deserialize, Serialize};

/// Entries kept at most: far more than a group's signatures.
const CAPACITY: usize = 8192;

/// `KeyType` in Typewriter.sol.
const KEY_TYPE_P256: u8 = 0;
const KEY_TYPE_WEBAUTHN_P256: u8 = 1;
const KEY_TYPE_SECP256K1: u8 = 2;

// -----------------------------------------------------------------------------
// Wire types

#[derive(Deserialize)]
pub struct PrefetchParams {
    /// The contract's `DOMAIN_SEPARATOR`.
    domain_separator: B256,
    /// `AUTHORIZATION_TYPEHASH`.
    typehash: B256,
    signatures: Vec<SignedAuthorization>,
}

/// An authorization, with the key type and public key it is predicted to be
/// verified with.
#[derive(Deserialize)]
struct SignedAuthorization {
    key_type: u8,
    public_key: Bytes,
    signature: Bytes,
    account_id: B256,
    credential_id: U256,
    nonce: U256,
    expiration: U256,
    mutation: u8,
    mutation_data: Bytes,
}

#[derive(Serialize, Default, Debug, PartialEq, Eq)]
pub struct Stats {
    /// Checks queued for the workers.
    pub prefetched: u64,
    /// Lookups that found a result, after waiting for a worker or not.
    pub hits: u64,
    /// Hits that waited for a worker to finish.
    pub waits: u64,
    /// Lookups that ran the check themselves.
    pub misses: u64,
}

// -----------------------------------------------------------------------------
// Predicting the precompile calls

/// The arguments of one crypto call: what the cache is keyed on.
#[derive(Clone, Copy, PartialEq, Eq, Hash, Debug)]
enum Check {
    Ecrecover {
        sig: [u8; 64],
        recid: u8,
        msg: [u8; 32],
    },
    P256 {
        msg: [u8; 32],
        sig: [u8; 64],
        pk: [u8; 64],
    },
}

#[derive(Clone, Debug, PartialEq)]
enum Outcome {
    Recovered(Result<[u8; 32], PrecompileHalt>),
    Verified(bool),
}

impl Check {
    fn run(&self) -> Outcome {
        match self {
            Check::Ecrecover { sig, recid, msg } => {
                Outcome::Recovered(DefaultCrypto.secp256k1_ecrecover(sig, *recid, msg))
            }
            Check::P256 { msg, sig, pk } => {
                Outcome::Verified(DefaultCrypto.secp256r1_verify_signature(msg, sig, pk))
            }
        }
    }
}

impl PrefetchParams {
    fn checks(&self) -> Vec<Check> {
        self.signatures
            .iter()
            .filter_map(|authorization| authorization.check(self))
            .collect()
    }
}

impl SignedAuthorization {
    /// `_authorizationDigest`.
    fn digest(&self, params: &PrefetchParams) -> [u8; 32] {
        let mut encoded = [0u8; 7 * 32];
        encoded[0..32].copy_from_slice(params.typehash.as_slice());
        encoded[32..64].copy_from_slice(self.account_id.as_slice());
        encoded[64..96].copy_from_slice(&self.credential_id.to_be_bytes::<32>());
        encoded[96..128].copy_from_slice(&self.nonce.to_be_bytes::<32>());
        encoded[128..160].copy_from_slice(&self.expiration.to_be_bytes::<32>());
        encoded[191] = self.mutation;
        encoded[192..224].copy_from_slice(keccak256(&self.mutation_data).as_slice());
        let struct_hash = keccak256(encoded);

        let mut message = [0u8; 66];
        message[0..2].copy_from_slice(b"\x19\x01");
        message[2..34].copy_from_slice(params.domain_separator.as_slice());
        message[34..66].copy_from_slice(struct_hash.as_slice());
        keccak256(message).0
    }

    /// The crypto call `verifySignature` makes, or `None` if it makes none or
    /// the signature does not decode.
    fn check(&self, params: &PrefetchParams) -> Option<Check> {
        let digest = self.digest(params);
        let signature = &self.signature[..];
        match self.key_type {
            KEY_TYPE_SECP256K1 => {
                // `r ‖ s ‖ v`, a `v` below 27 taken as `v + 27`, then
                // `ecrecover(digest, v, r, s)`, and the precompile only
                // recovers with a `v` of 27 or 28.
                if signature.len() != 65 {
                    return None;
                }
                let v = match signature[64] {
                    v @ 0..27 => v + 27,
                    v => v,
                };
                if !matches!(v, 27 | 28) {
                    return None;
                }
                Some(Check::Ecrecover {
                    sig: signature[..64].try_into().ok()?,
                    recid: v - 27,
                    msg: digest,
                })
            }
            KEY_TYPE_P256 => Some(Check::P256 {
                msg: DefaultCrypto.sha256(&digest),
                sig: signature.get(..64)?.try_into().ok()?,
                pk: p256_public_key(&self.public_key)?,
            }),
            KEY_TYPE_WEBAUTHN_P256 => {
                let auth_data = dynamic_bytes(signature, 0)?;
                let client_data_json = dynamic_bytes(signature, 1)?;
                let mut preimage = auth_data.to_vec();
                preimage.extend_from_slice(&DefaultCrypto.sha256(client_data_json));
                let mut sig = [0u8; 64];
                sig[..32].copy_from_slice(word(signature, 3)?);
                sig[32..].copy_from_slice(word(signature, 4)?);
                Some(Check::P256 {
                    msg: DefaultCrypto.sha256(&preimage),
                    sig,
                    pk: p256_public_key(&self.public_key)?,
                })
            }
            _ => None,
        }
    }
}

/// `decodeP256PublicKey`: `x ‖ y`.
fn p256_public_key(public_key: &[u8]) -> Option<[u8; 64]> {
    let xy = if public_key.len() == 65 {
        &public_key[1..]
    } else {
        public_key.get(..64)?
    };
    xy.try_into().ok()
}

/// The `index`th 32-byte word of an ABI encoding.
fn word(encoded: &[u8], index: usize) -> Option<&[u8]> {
    encoded.get(index * 32..(index + 1) * 32)
}

/// The `bytes` whose offset is the `index`th word of an ABI encoding.
fn dynamic_bytes(encoded: &[u8], index: usize) -> Option<&[u8]> {
    let as_usize = |word: &[u8]| usize::try_from(U256::from_be_slice(word)).ok();
    let offset = as_usize(word(encoded, index)?)?;
    let len = as_usize(encoded.get(offset..offset.checked_add(32)?)?)?;
    let start = offset + 32;
    encoded.get(start..start.checked_add(len)?)
}

// -----------------------------------------------------------------------------
// Cache

enum Slot {
    Queued,
    Running,
    Done(Outcome),
}

struct Entry {
    slot: Slot,
    generation: u64,
}

#[derive(Default)]
struct State {
    entries: HashMap<Check, Entry>,
    /// Entries by age. An item whose generation no longer matches its
    /// entry's is stale, from an entry already used.
    order: VecDeque<(Check, u64)>,
    next_generation: u64,
}

pub struct Cache {
    state: Mutex<State>,
    /// Signalled whenever a worker finishes a check.
    finished: Condvar,
    jobs: Mutex<mpsc::Sender<Check>>,
    prefetched: AtomicU64,
    hits: AtomicU64,
    waits: AtomicU64,
    misses: AtomicU64,
}

impl Cache {
    /// Starts `workers` threads, which live as long as the process.
    fn start(workers: usize) -> &'static Cache {
        let (sender, receiver) = mpsc::channel::<Check>();
        let cache: &'static Cache = Box::leak(Box::new(Cache {
            state: Mutex::default(),
            finished: Condvar::new(),
            jobs: Mutex::new(sender),
            prefetched: AtomicU64::new(0),
            hits: AtomicU64::new(0),
            waits: AtomicU64::new(0),
            misses: AtomicU64::new(0),
        }));
        let receiver: &'static Mutex<mpsc::Receiver<Check>> =
            Box::leak(Box::new(Mutex::new(receiver)));
        for _ in 0..workers {
            thread::Builder::new()
                .name("typewriter-verify".into())
                .spawn(move || cache.work(receiver))
                .expect("spawn signature worker");
        }
        cache
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn work(&self, receiver: &Mutex<mpsc::Receiver<Check>>) {
        loop {
            let Ok(check) = receiver.lock().unwrap_or_else(|e| e.into_inner()).recv() else {
                return;
            };
            {
                let mut state = self.lock();
                match state.entries.get_mut(&check) {
                    Some(entry) if matches!(entry.slot, Slot::Queued) => {
                        entry.slot = Slot::Running;
                    }
                    // Used or dropped before its turn.
                    _ => continue,
                }
            }
            let outcome = check.run();
            let mut state = self.lock();
            if let Some(entry) = state.entries.get_mut(&check) {
                if matches!(entry.slot, Slot::Running) {
                    entry.slot = Slot::Done(outcome);
                }
            }
            drop(state);
            self.finished.notify_all();
        }
    }

    /// Queues the checks not already cached.
    fn prefetch(&self, checks: Vec<Check>) -> usize {
        let mut queued = Vec::with_capacity(checks.len());
        let mut state = self.lock();
        for check in checks {
            if state.entries.contains_key(&check) {
                continue;
            }
            let generation = state.next_generation;
            state.next_generation += 1;
            state.entries.insert(
                check,
                Entry {
                    slot: Slot::Queued,
                    generation,
                },
            );
            state.order.push_back((check, generation));
            while state.order.len() > CAPACITY {
                let (old, generation) = state.order.pop_front().expect("over capacity");
                if state
                    .entries
                    .get(&old)
                    .is_some_and(|entry| entry.generation == generation)
                {
                    state.entries.remove(&old);
                }
            }
            queued.push(check);
        }
        drop(state);
        let jobs = self.jobs.lock().unwrap_or_else(|e| e.into_inner());
        for &check in &queued {
            // Workers never exit while the sender lives.
            let _ = jobs.send(check);
        }
        self.prefetched
            .fetch_add(queued.len() as u64, Ordering::Relaxed);
        queued.len()
    }

    /// The check's outcome: from the cache if a worker ran or is running it,
    /// else by running it now. Removes it from the cache either way.
    fn take(&self, check: &Check) -> Outcome {
        let mut state = self.lock();
        let mut waited = false;
        loop {
            match state.entries.get(check).map(|entry| &entry.slot) {
                Some(Slot::Done(_)) => {
                    let Some(Entry {
                        slot: Slot::Done(outcome),
                        ..
                    }) = state.entries.remove(check)
                    else {
                        unreachable!("matched above")
                    };
                    self.hits.fetch_add(1, Ordering::Relaxed);
                    if waited {
                        self.waits.fetch_add(1, Ordering::Relaxed);
                    }
                    return outcome;
                }
                Some(Slot::Running) => {
                    waited = true;
                    state = self.finished.wait(state).unwrap_or_else(|e| e.into_inner());
                }
                // Not started yet: run it here rather than wait for a turn.
                Some(Slot::Queued) => {
                    state.entries.remove(check);
                    break;
                }
                None => break,
            }
        }
        drop(state);
        self.misses.fetch_add(1, Ordering::Relaxed);
        check.run()
    }

    fn stats(&self) -> Stats {
        Stats {
            prefetched: self.prefetched.load(Ordering::Relaxed),
            hits: self.hits.load(Ordering::Relaxed),
            waits: self.waits.load(Ordering::Relaxed),
            misses: self.misses.load(Ordering::Relaxed),
        }
    }
}

// -----------------------------------------------------------------------------
// The process-wide provider

/// `None` if another crypto provider was installed or used first, and then
/// nothing is prefetched.
fn cache() -> Option<&'static Cache> {
    static CACHE: OnceLock<Option<&'static Cache>> = OnceLock::new();
    *CACHE.get_or_init(|| {
        let workers = thread::available_parallelism()
            .map_or(1, |n| n.get().saturating_sub(1))
            .clamp(1, 3);
        let cache = Cache::start(workers);
        install_crypto(CachedCrypto(cache)).then_some(cache)
    })
}

/// Installs the cached crypto provider. Call it before any EVM runs: revm
/// fixes the provider on its first precompile call.
pub fn install() {
    cache();
}

/// Queues the checks `params_json` predicts, and returns how many it
/// queued. Best effort: params it cannot parse queue nothing.
pub fn prefetch_json(params_json: &str) -> u32 {
    let (Some(cache), Ok(params)) = (cache(), serde_json::from_str::<PrefetchParams>(params_json))
    else {
        return 0;
    };
    cache.prefetch(params.checks()) as u32
}

pub fn stats() -> Stats {
    cache().map(Cache::stats).unwrap_or_default()
}

/// The default crypto, but ecrecover and P-256 verification are looked up in
/// the cache first.
#[derive(Debug)]
struct CachedCrypto(&'static Cache);

impl std::fmt::Debug for Cache {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Cache").finish_non_exhaustive()
    }
}

impl Crypto for CachedCrypto {
    fn secp256k1_ecrecover(
        &self,
        sig: &[u8; 64],
        recid: u8,
        msg: &[u8; 32],
    ) -> Result<[u8; 32], PrecompileHalt> {
        let check = Check::Ecrecover {
            sig: *sig,
            recid,
            msg: *msg,
        };
        match self.0.take(&check) {
            Outcome::Recovered(result) => result,
            Outcome::Verified(_) => unreachable!("an ecrecover check recovers"),
        }
    }

    fn secp256r1_verify_signature(&self, msg: &[u8; 32], sig: &[u8; 64], pk: &[u8; 64]) -> bool {
        let check = Check::P256 {
            msg: *msg,
            sig: *sig,
            pk: *pk,
        };
        match self.0.take(&check) {
            Outcome::Verified(valid) => valid,
            Outcome::Recovered(_) => unreachable!("a P-256 check verifies"),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use monad_revm::precompiles::MONAD_ECRECOVER;
    use revm::primitives::hex;
    use revm_precompile::{secp256r1::P256VERIFY_OSAKA, Precompile, PrecompileOutput};

    /// From go-ethereum's ecrecover tests: recovers 0xceac…699d.
    const ECRECOVER_INPUT: &str = "38d18acb67d25c8bb9942764b62f18e17054f66a817bd4295423adf9ed98873e000000000000000000000000000000000000000000000000000000000000001b38d18acb67d25c8bb9942764b62f18e17054f66a817bd4295423adf9ed98873e789d1dd423d25f0772d2748d60f7e4b81bb14d086eba8e8e8efb6dcff8a4ae02";
    /// From revm's P256VERIFY tests: a valid signature.
    const P256_INPUT: &str = "4cee90eb86eaa050036147a12d49004b6b9c72bd725d39d4785011fe190f0b4da73bd4903f0ce3b639bbbf6e8e80d16931ff4bcf5993d58468e8fb19086e8cac36dbcd03009df8c59286b162af3bd7fcc0450c9aa81be5d10d312af6c66b1d604aebd3099c618202fcfe16ae7770b0c49ab5eadf74b754204a3bb6060e44eff37618b065f9832de4ca6ca971a7a1adc826d0f7c00181a5fb2ddf79ae00b4e10e";

    fn check_of(precompile: &Precompile, input: &[u8]) -> Check {
        if precompile.address() == MONAD_ECRECOVER.address() {
            Check::Ecrecover {
                sig: input[64..128].try_into().unwrap(),
                recid: input[63] - 27,
                msg: input[..32].try_into().unwrap(),
            }
        } else {
            Check::P256 {
                msg: input[..32].try_into().unwrap(),
                sig: input[32..96].try_into().unwrap(),
                pk: input[96..160].try_into().unwrap(),
            }
        }
    }

    fn run(precompile: &Precompile, input: &[u8]) -> PrecompileOutput {
        precompile.execute(input, 100_000, 0).unwrap()
    }

    fn cached(cache: &Cache, check: &Check) -> bool {
        cache.lock().entries.contains_key(check)
    }

    /// Waits until a worker has run the check.
    fn wait_done(cache: &Cache, check: &Check) {
        let mut state = cache.lock();
        while !matches!(
            state.entries.get(check).map(|e| &e.slot),
            Some(Slot::Done(_))
        ) {
            state = cache.finished.wait(state).unwrap();
        }
    }

    #[test]
    fn hits_and_misses_give_the_same_output_and_gas() {
        install();
        let cache = cache().expect("the cached crypto is installed");

        let mut invalid_p256 = hex::decode(P256_INPUT).unwrap();
        invalid_p256[40] ^= 1;
        let mut other_ecrecover = hex::decode(ECRECOVER_INPUT).unwrap();
        other_ecrecover[100] ^= 1;
        let cases = [
            (&MONAD_ECRECOVER, hex::decode(ECRECOVER_INPUT).unwrap()),
            (&MONAD_ECRECOVER, other_ecrecover),
            (&P256VERIFY_OSAKA, hex::decode(P256_INPUT).unwrap()),
            (&P256VERIFY_OSAKA, invalid_p256),
        ];
        for (precompile, input) in cases {
            let check = check_of(precompile, &input);
            let uncached = run(precompile, &input);

            // A hit: the worker's result is used up.
            cache.prefetch(vec![check]);
            wait_done(cache, &check);
            assert_eq!(run(precompile, &input), uncached);
            assert!(!cached(cache, &check));

            // A misprediction: another input is cached, and stays cached.
            let mut mispredicted = input.clone();
            mispredicted[0] ^= 1;
            let mispredicted = check_of(precompile, &mispredicted);
            cache.prefetch(vec![mispredicted]);
            wait_done(cache, &mispredicted);
            assert_eq!(run(precompile, &input), uncached);
            assert!(cached(cache, &mispredicted));
        }
        let valid = run(&P256VERIFY_OSAKA, &hex::decode(P256_INPUT).unwrap());
        assert_eq!(valid.bytes[..], B256::with_last_byte(1)[..]);
        let recovered = run(&MONAD_ECRECOVER, &hex::decode(ECRECOVER_INPUT).unwrap());
        assert_eq!(
            recovered.bytes[12..],
            hex!("ceaccac640adf55b2028469bd36ba501f28b699d")
        );
    }

    #[test]
    fn a_running_check_is_waited_for_and_a_queued_one_run_inline() {
        let cache = Cache::start(1);
        let checks: Vec<Check> = (0..64u8)
            .map(|i| {
                let mut input = hex::decode(P256_INPUT).unwrap();
                input[0] = i;
                check_of(&P256VERIFY_OSAKA, &input)
            })
            .collect();
        cache.prefetch(checks.clone());
        for check in &checks {
            assert_eq!(cache.take(check), check.run());
        }
        let stats = cache.stats();
        assert_eq!(stats.prefetched, 64);
        assert_eq!(stats.hits + stats.misses, 64);
        assert!(cache.lock().entries.is_empty());
    }

    #[test]
    fn old_entries_are_dropped_past_capacity() {
        let cache = Cache::start(1);
        let check = |i: usize| Check::Ecrecover {
            sig: [0; 64],
            recid: 0,
            msg: U256::from(i).to_be_bytes(),
        };
        cache.prefetch((0..CAPACITY + 10).map(check).collect());
        let state = cache.lock();
        assert_eq!(state.entries.len(), CAPACITY);
        assert!(!state.entries.contains_key(&check(0)));
        assert!(state.entries.contains_key(&check(CAPACITY + 9)));
    }

    fn authorization(key_type: u8, public_key: &[u8], signature: &[u8]) -> SignedAuthorization {
        SignedAuthorization {
            key_type,
            public_key: Bytes::copy_from_slice(public_key),
            signature: Bytes::copy_from_slice(signature),
            account_id: B256::repeat_byte(0xac),
            credential_id: U256::from(1),
            nonce: U256::from(7),
            expiration: U256::ZERO,
            mutation: 3,
            mutation_data: Bytes::from_static(&[1, 2, 3]),
        }
    }

    fn params(signatures: Vec<SignedAuthorization>) -> PrefetchParams {
        PrefetchParams {
            domain_separator: B256::repeat_byte(0xd0),
            typehash: B256::repeat_byte(0x7e),
            signatures,
        }
    }

    #[test]
    fn predicts_each_key_types_precompile_input() {
        let xy = [0x11u8; 64];
        let mut uncompressed = vec![0x04];
        uncompressed.extend_from_slice(&xy);
        let rs = [0x22u8; 64];
        // r ‖ s ‖ v, with a v of 1 taken as 28.
        let mut secp = rs.to_vec();
        secp.push(1);

        // abi.encode(bytes authData, bytes clientDataJSON, uint256, r, s).
        let word = |n: usize| U256::from(n).to_be_bytes::<32>();
        let mut webauthn = Vec::new();
        webauthn.extend_from_slice(&word(5 * 32));
        webauthn.extend_from_slice(&word(7 * 32));
        webauthn.extend_from_slice(&word(23));
        webauthn.extend_from_slice(&rs);
        webauthn.extend_from_slice(&word(3));
        webauthn.extend_from_slice(&[0xaa; 32]);
        webauthn.extend_from_slice(&word(2));
        webauthn.extend_from_slice(&[0xbb; 32]);

        let params = params(vec![
            authorization(KEY_TYPE_SECP256K1, &[], &secp),
            authorization(KEY_TYPE_P256, &uncompressed, &rs),
            authorization(KEY_TYPE_P256, &xy, &rs),
            authorization(KEY_TYPE_WEBAUTHN_P256, &uncompressed, &webauthn),
            // v must be 27 or 28, and a signature must decode.
            authorization(KEY_TYPE_SECP256K1, &[], &[&rs[..], &[29]].concat()),
            authorization(KEY_TYPE_SECP256K1, &[], &rs),
            authorization(KEY_TYPE_P256, &xy, &rs[..63]),
            authorization(KEY_TYPE_WEBAUTHN_P256, &xy, &webauthn[..257]),
            authorization(3, &xy, &rs),
        ]);
        let digest = params.signatures[0].digest(&params);
        let checks = params.checks();
        assert_eq!(checks.len(), 4);

        assert_eq!(
            checks[0],
            Check::Ecrecover {
                sig: rs,
                recid: 1,
                msg: digest
            }
        );
        let p256 = Check::P256 {
            msg: DefaultCrypto.sha256(&digest),
            sig: rs,
            pk: xy,
        };
        assert_eq!(checks[1], p256);
        assert_eq!(checks[2], p256);
        let mut preimage = vec![0xaa; 3];
        preimage.extend_from_slice(&DefaultCrypto.sha256(&[0xbb; 2]));
        assert_eq!(
            checks[3],
            Check::P256 {
                msg: DefaultCrypto.sha256(&preimage),
                sig: rs,
                pk: xy
            }
        );
    }
}
