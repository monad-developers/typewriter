// napi-rs addon: the production transport for typewriter-evm.
//
// The native class owns one `EvmHarness` (see `harness.rs`). The constructor
// takes the JSON init params, and `call` forwards a JSON request and returns
// a JSON response. The TypeScript client owns one instance per `createEVM()`.

mod harness;
mod signatures;

use harness::{dispatch_json, EvmHarness};
use napi_derive::napi;

#[napi]
pub struct NativeEvm {
    harness: EvmHarness,
}

#[napi]
impl NativeEvm {
    #[napi(constructor)]
    pub fn new(params_json: String) -> napi::Result<Self> {
        signatures::install();
        let harness = EvmHarness::from_json(&params_json).map_err(napi::Error::from_reason)?;
        Ok(Self { harness })
    }

    #[napi]
    pub fn call(&mut self, request_json: String) -> String {
        dispatch_json(&mut self.harness, &request_json)
    }

    /// Queues the signature checks `params_json` predicts on worker threads,
    /// and returns how many it queued. Never fails: a prediction only saves
    /// time, so params it cannot use queue nothing.
    #[napi]
    pub fn prefetch_signatures(&self, params_json: String) -> u32 {
        signatures::prefetch_json(&params_json)
    }

    /// The signature cache's counters since the process started, as JSON.
    #[napi]
    pub fn signature_cache_stats(&self) -> String {
        serde_json::to_string(&signatures::stats()).unwrap_or_default()
    }
}
