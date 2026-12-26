#[cfg(windows)]
mod wasapi_win;

use std::io::{self, BufRead, Write};
use std::process::ExitCode;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use meetrec_capture::protocol::{is_stop_command, usage_text, CliArgs, RunMode, TelemetryEvent};

/// Synchronized JSONL telemetry writer that flushes one complete JSON object per line to `stderr`.
#[derive(Clone, Default)]
pub struct TelemetryEmitter {
    lock: Arc<Mutex<()>>,
}

impl TelemetryEmitter {
    pub fn emit(&self, event: &TelemetryEvent) {
        if let Ok(line) = event.to_json_line() {
            let _guard = self.lock.lock().expect("telemetry lock poisoned");
            let mut stderr = io::stderr().lock();
            let _ = writeln!(stderr, "{line}");
            let _ = stderr.flush();
        }
    }
}

fn spawn_stdin_stop_watcher(stop_flag: Arc<AtomicBool>) {
    thread::spawn(move || {
        let stdin = io::stdin();
        let mut reader = stdin.lock();
        let mut line = String::new();
        loop {
            line.clear();
            match reader.read_line(&mut line) {
                Ok(bytes_read) => {
                    if is_stop_command(bytes_read, &line) {
                        stop_flag.store(true, Ordering::Release);
                        break;
                    }
                }
                Err(_) => {
                    stop_flag.store(true, Ordering::Release);
                    break;
                }
            }
        }
    });
}

fn main() -> ExitCode {
    let telemetry = TelemetryEmitter::default();

    let args = match CliArgs::parse(std::env::args().skip(1)) {
        Ok(parsed) => parsed,
        Err(message) => {
            telemetry.emit(&TelemetryEvent::Error { message });
            return ExitCode::from(2);
        }
    };

    if args.run_mode == RunMode::Help {
        println!("{}", usage_text());
        return ExitCode::SUCCESS;
    }

    run_platform(&args, telemetry)
}

#[cfg(windows)]
fn run_platform(args: &CliArgs, telemetry: TelemetryEmitter) -> ExitCode {
    match args.run_mode {
        RunMode::ListDevices => match wasapi_win::list_devices() {
            Ok(devices) => match serde_json::to_string(&devices) {
                Ok(json) => {
                    let mut stdout = io::stdout().lock();
                    if writeln!(stdout, "{json}")
                        .and_then(|()| stdout.flush())
                        .is_err()
                    {
                        return ExitCode::FAILURE;
                    }
                    ExitCode::SUCCESS
                }
                Err(err) => {
                    telemetry.emit(&TelemetryEvent::Error {
                        message: format!("Failed serializing device list: {err}"),
                    });
                    ExitCode::FAILURE
                }
            },
            Err(message) => {
                telemetry.emit(&TelemetryEvent::Error { message });
                ExitCode::FAILURE
            }
        },
        RunMode::PcmStdout | RunMode::ProbeOnly => {
            let stop_flag = Arc::new(AtomicBool::new(false));
            spawn_stdin_stop_watcher(Arc::clone(&stop_flag));
            match wasapi_win::run_capture(args, stop_flag, telemetry.clone()) {
                Ok(()) => ExitCode::SUCCESS,
                Err(message) => {
                    telemetry.emit(&TelemetryEvent::Error { message });
                    ExitCode::FAILURE
                }
            }
        }
        RunMode::Help => ExitCode::SUCCESS,
    }
}

#[cfg(not(windows))]
fn run_platform(args: &CliArgs, telemetry: TelemetryEmitter) -> ExitCode {
    // Keep stop-watcher wired in cross-platform builds so clippy checks it on Linux too.
    let _ = spawn_stdin_stop_watcher;
    let _ = args;
    telemetry.emit(&TelemetryEvent::Error {
        message: "Windows WASAPI capture is only supported on Windows".to_string(),
    });
    ExitCode::FAILURE
}
