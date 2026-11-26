// napi-rs addon: the production transport for typewriter-evm.
//
// The native class owns one `EvmHarness` (see `harness.rs`) on a thread of its
// own, which runs requests one at a time in the order they are made. The
// constructor takes the JSON init params, and `call` forwards a JSON request
// and returns a JSON response. The TypeScript client owns one instance per
// `createEVM()`.
//
// `call` blocks until its response. `executeGroup` queues its request and
// returns a promise, so the JS thread runs on while the group executes. Both
// queue in the order they are called, so a `call` made while a group runs
// waits for it and sees its state.

mod harness;

use std::{
    sync::mpsc::{channel, sync_channel, Receiver, Sender, SyncSender},
    thread,
};

use harness::{dispatch_json, execute_group_json, EvmHarness};
use napi::{bindgen_prelude::AsyncTask, Env, Task};
use napi_derive::napi;

enum Job {
    Call(String, SyncSender<String>),
    ExecuteGroup(String, SyncSender<String>),
}

#[napi]
pub struct NativeEvm {
    jobs: Sender<Job>,
}

const STOPPED: &str = "evm thread stopped";

#[napi]
impl NativeEvm {
    #[napi(constructor)]
    pub fn new(params_json: String) -> napi::Result<Self> {
        let (jobs, queued) = channel::<Job>();
        let (started, start) = sync_channel::<Result<(), String>>(1);
        // The harness is made and used only on this thread. It ends when the
        // instance is dropped, which closes `jobs`.
        thread::Builder::new()
            .name("typewriter-evm".into())
            .spawn(move || {
                let mut harness = match EvmHarness::from_json(&params_json) {
                    Ok(harness) => harness,
                    Err(error) => {
                        let _ = started.send(Err(error));
                        return;
                    }
                };
                let _ = started.send(Ok(()));
                while let Ok(job) = queued.recv() {
                    let (response, reply) = match job {
                        Job::Call(request, reply) => (dispatch_json(&mut harness, &request), reply),
                        Job::ExecuteGroup(params, reply) => {
                            (execute_group_json(&mut harness, &params), reply)
                        }
                    };
                    let _ = reply.send(response);
                }
            })
            .map_err(|e| napi::Error::from_reason(format!("spawn evm thread: {e}")))?;
        start
            .recv()
            .map_err(|_| napi::Error::from_reason(STOPPED))?
            .map_err(napi::Error::from_reason)?;
        Ok(Self { jobs })
    }

    #[napi]
    pub fn call(&self, request_json: String) -> napi::Result<String> {
        let (reply, response) = sync_channel(1);
        self.send(Job::Call(request_json, reply))?;
        response
            .recv()
            .map_err(|_| napi::Error::from_reason(STOPPED))
    }

    /// Resolves with the same JSON as a `call` with an `executeGroup` request
    /// with id 0.
    #[napi(ts_return_type = "Promise<string>")]
    pub fn execute_group(&self, params_json: String) -> napi::Result<AsyncTask<AwaitGroup>> {
        let (reply, response) = sync_channel(1);
        self.send(Job::ExecuteGroup(params_json, reply))?;
        Ok(AsyncTask::new(AwaitGroup { response }))
    }
}

impl NativeEvm {
    fn send(&self, job: Job) -> napi::Result<()> {
        self.jobs
            .send(job)
            .map_err(|_| napi::Error::from_reason(STOPPED))
    }
}

/// Waits off the JS thread for a group the evm thread runs.
pub struct AwaitGroup {
    response: Receiver<String>,
}

impl Task for AwaitGroup {
    type Output = String;
    type JsValue = String;

    fn compute(&mut self) -> napi::Result<String> {
        self.response
            .recv()
            .map_err(|_| napi::Error::from_reason(STOPPED))
    }

    fn resolve(&mut self, _env: Env, output: String) -> napi::Result<String> {
        Ok(output)
    }
}
