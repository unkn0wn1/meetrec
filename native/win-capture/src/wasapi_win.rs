//! Windows WASAPI microphone + render loopback capture engine.
//!
//! All Win32 / COM `unsafe` FFI is strictly encapsulated inside this module with
//! explicit `// SAFETY:` invariants. Platform-independent DSP and CLI/JSONL code
//! in `dsp.rs`, `protocol.rs`, and `main.rs` remains 100% safe Rust.

use std::io::{self, Write};
use std::ptr;
use std::slice;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use windows::core::{implement, Error, GUID, HRESULT, PCWSTR, PWSTR};
use windows::Win32::Devices::FunctionDiscovery::PKEY_Device_FriendlyName;
use windows::Win32::Foundation::{RPC_E_CHANGED_MODE, S_FALSE, S_OK};
use windows::Win32::Media::Audio::{
    eCapture, eCommunications, eConsole, eRender, EDataFlow, ERole, IAudioCaptureClient,
    IAudioClient, IMMDevice, IMMDeviceEnumerator, IMMNotificationClient,
    IMMNotificationClient_Impl, MMDeviceEnumerator, AUDCLNT_BUFFERFLAGS_SILENT,
    AUDCLNT_E_DEVICE_INVALIDATED, AUDCLNT_E_ENDPOINT_CREATE_FAILED, AUDCLNT_E_SERVICE_NOT_RUNNING,
    AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_LOOPBACK, DEVICE_STATE, DEVICE_STATE_ACTIVE,
    WAVEFORMATEX, WAVEFORMATEXTENSIBLE, WAVE_FORMAT_PCM,
};
use windows::Win32::Media::KernelStreaming::{KSDATAFORMAT_SUBTYPE_PCM, WAVE_FORMAT_EXTENSIBLE};
use windows::Win32::Media::Multimedia::{KSDATAFORMAT_SUBTYPE_IEEE_FLOAT, WAVE_FORMAT_IEEE_FLOAT};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize, CLSCTX_ALL,
    COINIT_MULTITHREADED, STGM_READ,
};
use windows::Win32::UI::Shell::PropertiesSystem::PROPERTYKEY;

use crate::TelemetryEmitter;
use meetrec_capture::dsp::{
    decode_to_mono_f32, DualTrackMixer, Resampler, SampleFormat, StreamFormat,
};
use meetrec_capture::protocol::{
    CaptureMode, CliArgs, DeviceInfo, DeviceList, DeviceRole, RunMode, TelemetryEvent,
};

/// 100 ms WASAPI shared-mode ring buffer in 100-nanosecond REFTIME units.
const WASAPI_BUFFER_DURATION_HNS: i64 = 1_000_000;
const CAPTURE_POLL_SLEEP: Duration = Duration::from_millis(5);
const RECONNECT_RETRY_SLEEP: Duration = Duration::from_millis(250);
const TELEMETRY_INTERVAL_TICKS: u64 = 5; // 5 * 20 ms = 100 ms (~10 Hz)
const MAX_STOP_FLUSH_MS: usize = 200;

/// RAII guard for COM multithreaded apartment initialization on the current thread.
struct ComGuard {
    should_uninit: bool,
}

impl ComGuard {
    fn init_mta() -> Result<Self, String> {
        // SAFETY: `CoInitializeEx` is safe to call once per thread with `None` reserved pointer.
        let hr: HRESULT = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) };
        if hr == S_OK || hr == S_FALSE {
            Ok(Self {
                should_uninit: true,
            })
        } else if hr == RPC_E_CHANGED_MODE {
            // COM is already initialized on this thread in another apartment; do not uninitialize.
            Ok(Self {
                should_uninit: false,
            })
        } else {
            Err(format!("CoInitializeEx failed: {hr:?}"))
        }
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        if self.should_uninit {
            // SAFETY: Matches the successful `CoInitializeEx` call on this exact thread.
            unsafe {
                CoUninitialize();
            }
        }
    }
}

/// RAII wrapper for memory allocated by COM APIs via `CoTaskMemAlloc` (such as `GetMixFormat` or `GetId`).
struct CoTaskMemBox<T> {
    ptr: *mut T,
}

impl<T> CoTaskMemBox<T> {
    fn new(ptr: *mut T) -> Option<Self> {
        if ptr.is_null() {
            None
        } else {
            Some(Self { ptr })
        }
    }

    fn as_ptr(&self) -> *const T {
        self.ptr
    }
}

impl<T> Drop for CoTaskMemBox<T> {
    fn drop(&mut self) {
        if !self.ptr.is_null() {
            // SAFETY: `self.ptr` was allocated by COM `CoTaskMemAlloc` and is freed exactly once on drop.
            unsafe {
                CoTaskMemFree(Some(self.ptr.cast()));
            }
        }
    }
}

/// RAII wrapper that unregisters an `IMMNotificationClient` when dropped.
struct NotificationGuard {
    enumerator: IMMDeviceEnumerator,
    client: IMMNotificationClient,
}

impl NotificationGuard {
    fn register(
        enumerator: &IMMDeviceEnumerator,
        mic_changed: Arc<AtomicBool>,
        render_changed: Arc<AtomicBool>,
    ) -> Result<Self, String> {
        let client: IMMNotificationClient = DeviceChangeNotifier {
            mic_changed,
            render_changed,
        }
        .into();
        // SAFETY: Both `enumerator` and `client` are valid COM interfaces; `Drop` unregisters `client`.
        unsafe {
            enumerator
                .RegisterEndpointNotificationCallback(&client)
                .map_err(|e| format!("RegisterEndpointNotificationCallback failed: {e}"))?;
        }
        Ok(Self {
            enumerator: enumerator.clone(),
            client,
        })
    }
}

impl Drop for NotificationGuard {
    fn drop(&mut self) {
        // SAFETY: `self.client` was successfully registered on `self.enumerator`.
        let _ = unsafe {
            self.enumerator
                .UnregisterEndpointNotificationCallback(&self.client)
        };
    }
}

#[implement(IMMNotificationClient)]
struct DeviceChangeNotifier {
    mic_changed: Arc<AtomicBool>,
    render_changed: Arc<AtomicBool>,
}

impl IMMNotificationClient_Impl for DeviceChangeNotifier_Impl {
    fn OnDeviceStateChanged(
        &self,
        _pwstrdeviceid: &PCWSTR,
        _dwnewstate: DEVICE_STATE,
    ) -> windows::core::Result<()> {
        Ok(())
    }

    fn OnDeviceAdded(&self, _pwstrdeviceid: &PCWSTR) -> windows::core::Result<()> {
        Ok(())
    }

    fn OnDeviceRemoved(&self, _pwstrdeviceid: &PCWSTR) -> windows::core::Result<()> {
        Ok(())
    }

    fn OnDefaultDeviceChanged(
        &self,
        flow: EDataFlow,
        role: ERole,
        _pwstrdefaultdeviceid: &PCWSTR,
    ) -> windows::core::Result<()> {
        if role == eConsole || role == eCommunications {
            if flow == eCapture {
                self.mic_changed.store(true, Ordering::Release);
            } else if flow == eRender {
                self.render_changed.store(true, Ordering::Release);
            }
        }
        Ok(())
    }

    fn OnPropertyValueChanged(
        &self,
        _pwstrdeviceid: &PCWSTR,
        _key: &PROPERTYKEY,
    ) -> windows::core::Result<()> {
        Ok(())
    }
}

/// Enumerates all active WASAPI capture (mic) and render (speaker/headset) endpoints.
pub fn list_devices() -> Result<DeviceList, String> {
    let _com = ComGuard::init_mta()?;
    let enumerator = create_enumerator()?;

    let default_capture = default_device_id(&enumerator, eCapture);
    let default_render = default_device_id(&enumerator, eRender);

    let capture = enumerate_flow(&enumerator, eCapture, default_capture.as_deref())?;
    let render = enumerate_flow(&enumerator, eRender, default_render.as_deref())?;

    Ok(DeviceList { capture, render })
}

/// Runs live WASAPI capture in either `--pcm-stdout` or `--probe-only` mode until `stop_flag` is set.
pub fn run_capture(
    args: &CliArgs,
    stop_flag: Arc<AtomicBool>,
    telemetry: TelemetryEmitter,
) -> Result<(), String> {
    let _com = ComGuard::init_mta()?;
    let enumerator = create_enumerator()?;

    let mic_changed = Arc::new(AtomicBool::new(false));
    let render_changed = Arc::new(AtomicBool::new(false));
    let _notifier = NotificationGuard::register(
        &enumerator,
        Arc::clone(&mic_changed),
        Arc::clone(&render_changed),
    )
    .ok();

    let mixer = Arc::new(Mutex::new(DualTrackMixer::new(
        args.capture_mode,
        args.sample_rate,
    )));

    // Spawn microphone capture thread (fatal if initial open fails).
    let (mic_init_tx, mic_init_rx) = mpsc::sync_channel::<Result<Option<String>, String>>(1);
    let mic_handle = spawn_stream_thread(
        StreamWorkerConfig {
            role: DeviceRole::Mic,
            data_flow: eCapture,
            loopback: false,
            explicit_id: args.mic_id.clone(),
            target_sample_rate: args.sample_rate,
            required_at_startup: true,
        },
        Arc::clone(&mixer),
        Arc::clone(&stop_flag),
        Arc::clone(&mic_changed),
        telemetry.clone(),
        mic_init_tx,
    );

    let mic_name = match mic_init_rx.recv() {
        Ok(Ok(Some(name))) => name,
        Ok(Ok(None)) => {
            stop_flag.store(true, Ordering::Release);
            let _ = mic_handle.join();
            return Err("No active microphone endpoint found".to_string());
        }
        Ok(Err(err)) => {
            stop_flag.store(true, Ordering::Release);
            let _ = mic_handle.join();
            return Err(err);
        }
        Err(_) => {
            stop_flag.store(true, Ordering::Release);
            let _ = mic_handle.join();
            return Err(
                "Microphone capture thread terminated unexpectedly during startup".to_string(),
            );
        }
    };

    // Spawn render loopback capture thread in dual-track mode (non-fatal warning if unavailable).
    let (render_name, render_handle): (Option<String>, Option<JoinHandle<()>>) = if args
        .capture_mode
        == CaptureMode::DualTrack
    {
        let (render_init_tx, render_init_rx) =
            mpsc::sync_channel::<Result<Option<String>, String>>(1);
        let handle = spawn_stream_thread(
            StreamWorkerConfig {
                role: DeviceRole::Render,
                data_flow: eRender,
                loopback: true,
                explicit_id: args.render_id.clone(),
                target_sample_rate: args.sample_rate,
                required_at_startup: false,
            },
            Arc::clone(&mixer),
            Arc::clone(&stop_flag),
            Arc::clone(&render_changed),
            telemetry.clone(),
            render_init_tx,
        );
        let name = match render_init_rx.recv() {
            Ok(Ok(name)) => name,
            Ok(Err(err)) => {
                telemetry.emit(&TelemetryEvent::Warning {
                        message: format!(
                            "System render loopback unavailable ({err}); right channel will stay silent until a playback device is active"
                        ),
                    });
                None
            }
            Err(_) => None,
        };
        (name, Some(handle))
    } else {
        (None, None)
    };

    telemetry.emit(&TelemetryEvent::Started {
        mode: args.capture_mode,
        sample_rate: args.sample_rate,
        channels: args.capture_mode.channels(),
        mic_name,
        render_name,
    });

    // Pacing loop: emits synchronized 20 ms ticks (960 frames @ 48 kHz) anchored to a monotonic
    // clock so WASAPI loopback silence (0 packets) is padded cleanly with 0.0 samples on Right.
    // Note on Windows binary stdout: Rust's `std::io::stdout()` writes raw bytes directly via
    // Win32 `WriteFile` on `STD_OUTPUT_HANDLE` without CRT `\n` -> `\r\n` translation.
    let write_pcm = args.run_mode == RunMode::PcmStdout;
    let stdout = io::stdout();
    let mut stdout_lock = if write_pcm { Some(stdout.lock()) } else { None };

    let tick_frames = (args.sample_rate as usize / 50).max(1);
    let mut pcm_buf =
        Vec::with_capacity(tick_frames * usize::from(args.capture_mode.channels()) * 2);
    let start_instant = Instant::now();
    let mut tick_index: u64 = 0;
    let mut ticks_since_levels: u64 = 0;

    while !stop_flag.load(Ordering::Acquire) {
        tick_index += 1;
        ticks_since_levels += 1;
        let target_frames = tick_index * (tick_frames as u64);
        let target_elapsed =
            Duration::from_secs_f64(target_frames as f64 / f64::from(args.sample_rate));
        let deadline = start_instant + target_elapsed;

        sleep_until_or_stop(deadline, &stop_flag);
        if stop_flag.load(Ordering::Acquire) {
            break;
        }

        let levels = {
            let mut guard = mixer.lock().expect("mixer lock poisoned");
            guard.drain_tick(tick_frames, &mut pcm_buf);
            if ticks_since_levels >= TELEMETRY_INTERVAL_TICKS {
                ticks_since_levels = 0;
                Some(guard.take_levels())
            } else {
                None
            }
        };

        if let Some(out) = stdout_lock.as_mut() {
            if let Err(err) = out.write_all(&pcm_buf).and_then(|()| out.flush()) {
                if err.kind() == io::ErrorKind::BrokenPipe {
                    stop_flag.store(true, Ordering::Release);
                    break;
                }
                stop_flag.store(true, Ordering::Release);
                join_workers(mic_handle, render_handle);
                return Err(format!("Failed writing PCM to stdout: {err}"));
            }
        }

        if let Some(snap) = levels {
            telemetry.emit(&TelemetryEvent::Levels {
                mic_rms: snap.mic_rms,
                sys_rms: snap.sys_rms,
                mic_peak: snap.mic_peak,
                sys_peak: snap.sys_peak,
                written_sec: snap.written_sec,
            });
        }
    }

    // Stop workers first so any final packets land in the mixer before flushing.
    stop_flag.store(true, Ordering::Release);
    join_workers(mic_handle, render_handle);

    let final_written_sec = {
        let mut guard = mixer.lock().expect("mixer lock poisoned");
        let max_flush_frames = ((args.sample_rate as usize) * MAX_STOP_FLUSH_MS / 1000).max(1);
        let pending = guard.pending_frames().min(max_flush_frames);
        if pending > 0 {
            guard.drain_tick(pending, &mut pcm_buf);
            if let Some(out) = stdout_lock.as_mut() {
                let _ = out.write_all(&pcm_buf).and_then(|()| out.flush());
            }
        }
        guard.written_sec()
    };

    telemetry.emit(&TelemetryEvent::Stopped {
        written_sec: final_written_sec,
    });

    Ok(())
}

fn join_workers(mic_handle: JoinHandle<()>, render_handle: Option<JoinHandle<()>>) {
    let _ = mic_handle.join();
    if let Some(handle) = render_handle {
        let _ = handle.join();
    }
}

fn sleep_until_or_stop(deadline: Instant, stop_flag: &AtomicBool) {
    loop {
        if stop_flag.load(Ordering::Acquire) {
            return;
        }
        let now = Instant::now();
        if now >= deadline {
            return;
        }
        let remaining = deadline - now;
        thread::sleep(remaining.min(Duration::from_millis(5)));
    }
}

struct StreamWorkerConfig {
    role: DeviceRole,
    data_flow: EDataFlow,
    loopback: bool,
    explicit_id: Option<String>,
    target_sample_rate: u32,
    required_at_startup: bool,
}

struct ActiveWasapiStream {
    device_id: String,
    device_name: String,
    audio_client: IAudioClient,
    capture_client: IAudioCaptureClient,
    format: StreamFormat,
    resampler: Resampler,
}

impl ActiveWasapiStream {
    fn stop_quietly(&self) {
        // SAFETY: Calling `IAudioClient::Stop` on an initialized client is safe; errors are ignored on teardown.
        let _ = unsafe { self.audio_client.Stop() };
    }
}

impl Drop for ActiveWasapiStream {
    fn drop(&mut self) {
        self.stop_quietly();
    }
}

fn spawn_stream_thread(
    cfg: StreamWorkerConfig,
    mixer: Arc<Mutex<DualTrackMixer>>,
    stop_flag: Arc<AtomicBool>,
    default_changed: Arc<AtomicBool>,
    telemetry: TelemetryEmitter,
    init_tx: mpsc::SyncSender<Result<Option<String>, String>>,
) -> JoinHandle<()> {
    thread::spawn(move || {
        let _com = match ComGuard::init_mta() {
            Ok(guard) => guard,
            Err(err) => {
                let _ = init_tx.send(Err(err));
                return;
            }
        };

        let enumerator = match create_enumerator() {
            Ok(e) => e,
            Err(err) => {
                let _ = init_tx.send(Err(err));
                return;
            }
        };

        let mut active: Option<ActiveWasapiStream> = match open_stream(&enumerator, &cfg) {
            Ok(stream) => {
                let name = stream.device_name.clone();
                let _ = init_tx.send(Ok(Some(name)));
                Some(stream)
            }
            Err(err) => {
                if cfg.required_at_startup {
                    let _ = init_tx.send(Err(err));
                    return;
                }
                telemetry.emit(&TelemetryEvent::Warning {
                        message: format!(
                            "Render loopback unavailable at startup ({err}); right channel will stay silent until a playback device is active"
                        ),
                    });
                let _ = init_tx.send(Ok(None));
                None
            }
        };

        let mut mono_buf: Vec<f32> = Vec::with_capacity(4096);
        let mut resampled_buf: Vec<f32> = Vec::with_capacity(4096);
        let mut silence_buf: Vec<f32> = Vec::with_capacity(4096);
        let mut warned_disconnect = false;

        while !stop_flag.load(Ordering::Acquire) {
            // Check for default-device hot-swap when following the Windows system default.
            if cfg.explicit_id.is_none() && default_changed.swap(false, Ordering::AcqRel) {
                let next_default_id = default_device_id(&enumerator, cfg.data_flow);
                let current_id = active.as_ref().map(|s| s.device_id.as_str());
                if next_default_id.as_deref() != current_id {
                    active = None;
                    match open_stream(&enumerator, &cfg) {
                        Ok(stream) => {
                            warned_disconnect = false;
                            telemetry.emit(&TelemetryEvent::DeviceChanged {
                                role: cfg.role,
                                name: stream.device_name.clone(),
                            });
                            active = Some(stream);
                        }
                        Err(err) => {
                            if !warned_disconnect {
                                warned_disconnect = true;
                                telemetry.emit(&TelemetryEvent::Warning {
                                    message: format!(
                                        "{:?} endpoint switch pending ({err}); retrying",
                                        cfg.role
                                    ),
                                });
                            }
                        }
                    }
                }
            }

            let Some(stream) = active.as_mut() else {
                // Periodically attempt to attach/reattach when disconnected or initially absent.
                sleep_until_or_stop(Instant::now() + RECONNECT_RETRY_SLEEP, &stop_flag);
                if stop_flag.load(Ordering::Acquire) {
                    break;
                }
                if let Ok(new_stream) = open_stream(&enumerator, &cfg) {
                    warned_disconnect = false;
                    telemetry.emit(&TelemetryEvent::DeviceChanged {
                        role: cfg.role,
                        name: new_stream.device_name.clone(),
                    });
                    active = Some(new_stream);
                }
                continue;
            };

            match drain_wasapi_packets(
                stream,
                &mixer,
                cfg.role,
                &mut mono_buf,
                &mut resampled_buf,
                &mut silence_buf,
            ) {
                Ok(()) => {
                    thread::sleep(CAPTURE_POLL_SLEEP);
                }
                Err(err) => {
                    let invalidated = is_device_invalidated(&err);
                    // Drop the invalidated IAudioClient immediately before attempting reopen.
                    active = None;
                    if !warned_disconnect {
                        warned_disconnect = true;
                        let reason = if invalidated {
                            "device invalidated (unplugged or format changed)"
                        } else {
                            "capture read error"
                        };
                        telemetry.emit(&TelemetryEvent::Warning {
                            message: format!("{:?} {reason}: {err}; attempting recovery", cfg.role),
                        });
                    }
                    sleep_until_or_stop(Instant::now() + RECONNECT_RETRY_SLEEP, &stop_flag);
                }
            }
        }
    })
}

fn drain_wasapi_packets(
    stream: &mut ActiveWasapiStream,
    mixer: &Arc<Mutex<DualTrackMixer>>,
    role: DeviceRole,
    mono_buf: &mut Vec<f32>,
    resampled_buf: &mut Vec<f32>,
    silence_buf: &mut Vec<f32>,
) -> windows::core::Result<()> {
    let frame_bytes = stream.format.bytes_per_frame();

    loop {
        // SAFETY: `capture_client` is an active, started `IAudioCaptureClient` on this thread.
        let packet_frames = unsafe { stream.capture_client.GetNextPacketSize()? };
        if packet_frames == 0 {
            break;
        }

        let mut data_ptr: *mut u8 = ptr::null_mut();
        let mut num_frames: u32 = 0;
        let mut flags: u32 = 0;

        // SAFETY: Out pointers are valid stack locals; buffer is released before next `GetBuffer`.
        unsafe {
            stream.capture_client.GetBuffer(
                &mut data_ptr,
                &mut num_frames,
                &mut flags,
                None,
                None,
            )?;
        }

        let frames_usize = num_frames as usize;
        let is_silent = (flags & (AUDCLNT_BUFFERFLAGS_SILENT.0 as u32)) != 0;

        if frames_usize > 0 {
            if is_silent || data_ptr.is_null() {
                silence_buf.clear();
                silence_buf.resize(frames_usize, 0.0);
                stream.resampler.process(silence_buf, resampled_buf);
            } else {
                let byte_len = frames_usize * frame_bytes;
                // SAFETY: WASAPI guarantees `data_ptr` points to `num_frames * nBlockAlign` readable bytes
                // until `ReleaseBuffer(num_frames)` is called below.
                let raw_bytes = unsafe { slice::from_raw_parts(data_ptr, byte_len) };
                decode_to_mono_f32(raw_bytes, &stream.format, mono_buf);
                stream.resampler.process(mono_buf, resampled_buf);
            }

            if !resampled_buf.is_empty() {
                let mut guard = mixer.lock().expect("mixer lock poisoned");
                match role {
                    DeviceRole::Mic => guard.push_mic(resampled_buf),
                    DeviceRole::Render => guard.push_sys(resampled_buf),
                }
            }
        }

        // SAFETY: Matches the preceding successful `GetBuffer` call with the exact `num_frames`.
        unsafe {
            stream.capture_client.ReleaseBuffer(num_frames)?;
        }
    }

    Ok(())
}

fn is_device_invalidated(err: &Error) -> bool {
    let code = err.code();
    code == AUDCLNT_E_DEVICE_INVALIDATED
        || code == AUDCLNT_E_SERVICE_NOT_RUNNING
        || code == AUDCLNT_E_ENDPOINT_CREATE_FAILED
}

fn open_stream(
    enumerator: &IMMDeviceEnumerator,
    cfg: &StreamWorkerConfig,
) -> Result<ActiveWasapiStream, String> {
    let device = resolve_device(enumerator, cfg.data_flow, cfg.explicit_id.as_deref())?;
    let device_id = get_device_id(&device)?;
    let device_name = get_device_friendly_name(&device).unwrap_or_else(|| device_id.clone());

    // SAFETY: `Activate` creates an `IAudioClient` for the resolved WASAPI endpoint.
    let audio_client: IAudioClient = unsafe {
        device.Activate(CLSCTX_ALL, None).map_err(|e| {
            format!("IMMDevice::Activate(IAudioClient) failed for {device_name}: {e}")
        })?
    };

    // Always use the endpoint's native mix format (never forcing 48 kHz on a 16 kHz BT HFP headset).
    // SAFETY: `GetMixFormat` returns a `CoTaskMemAlloc`-allocated `WAVEFORMATEX` freed by `CoTaskMemBox`.
    let raw_fmt_ptr = unsafe {
        audio_client
            .GetMixFormat()
            .map_err(|e| format!("IAudioClient::GetMixFormat failed for {device_name}: {e}"))?
    };
    let fmt_box = CoTaskMemBox::new(raw_fmt_ptr)
        .ok_or_else(|| format!("GetMixFormat returned null pointer for {device_name}"))?;

    let stream_format = parse_wave_format(fmt_box.as_ptr())?;
    let stream_flags = if cfg.loopback {
        AUDCLNT_STREAMFLAGS_LOOPBACK
    } else {
        0
    };

    // SAFETY: `fmt_box.as_ptr()` is a valid `WAVEFORMATEX` returned by `GetMixFormat`.
    unsafe {
        audio_client
            .Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                stream_flags,
                WASAPI_BUFFER_DURATION_HNS,
                0,
                fmt_box.as_ptr(),
                None,
            )
            .map_err(|e| format!("IAudioClient::Initialize failed for {device_name}: {e}"))?;
    }

    // SAFETY: `audio_client` is initialized; `GetService` yields its `IAudioCaptureClient`.
    let capture_client: IAudioCaptureClient = unsafe {
        audio_client
            .GetService()
            .map_err(|e| format!("IAudioClient::GetService(IAudioCaptureClient) failed: {e}"))?
    };

    // SAFETY: `audio_client` is initialized and ready to begin streaming.
    unsafe {
        audio_client
            .Start()
            .map_err(|e| format!("IAudioClient::Start failed for {device_name}: {e}"))?;
    }

    let resampler = Resampler::new(stream_format.sample_rate, cfg.target_sample_rate);
    Ok(ActiveWasapiStream {
        device_id,
        device_name,
        audio_client,
        capture_client,
        format: stream_format,
        resampler,
    })
}

fn create_enumerator() -> Result<IMMDeviceEnumerator, String> {
    // SAFETY: COM is initialized on the calling thread via `ComGuard`.
    unsafe {
        CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
            .map_err(|e| format!("CoCreateInstance(MMDeviceEnumerator) failed: {e}"))
    }
}

fn resolve_device(
    enumerator: &IMMDeviceEnumerator,
    data_flow: EDataFlow,
    explicit_id: Option<&str>,
) -> Result<IMMDevice, String> {
    if let Some(id) = explicit_id {
        let mut wide: Vec<u16> = id.encode_utf16().collect();
        wide.push(0);
        // SAFETY: `wide` is null-terminated UTF-16 valid for the duration of `GetDevice`.
        return unsafe {
            enumerator
                .GetDevice(PCWSTR(wide.as_ptr()))
                .map_err(|e| format!("Failed to open endpoint ID '{id}': {e}"))
        };
    }

    // Prefer `eConsole`, falling back to `eCommunications` (matches standard Windows headset routing).
    // SAFETY: `enumerator` is a valid COM object.
    unsafe {
        enumerator
            .GetDefaultAudioEndpoint(data_flow, eConsole)
            .or_else(|_| enumerator.GetDefaultAudioEndpoint(data_flow, eCommunications))
            .map_err(|e| format!("No default WASAPI endpoint available: {e}"))
    }
}

fn default_device_id(enumerator: &IMMDeviceEnumerator, data_flow: EDataFlow) -> Option<String> {
    let device = resolve_device(enumerator, data_flow, None).ok()?;
    get_device_id(&device).ok()
}

fn enumerate_flow(
    enumerator: &IMMDeviceEnumerator,
    data_flow: EDataFlow,
    default_id: Option<&str>,
) -> Result<Vec<DeviceInfo>, String> {
    // SAFETY: `enumerator` is valid and `DEVICE_STATE_ACTIVE` is a valid filter mask.
    let collection = unsafe {
        enumerator
            .EnumAudioEndpoints(data_flow, DEVICE_STATE_ACTIVE)
            .map_err(|e| format!("EnumAudioEndpoints failed: {e}"))?
    };
    // SAFETY: `collection` is a valid `IMMDeviceCollection`.
    let count = unsafe {
        collection
            .GetCount()
            .map_err(|e| format!("IMMDeviceCollection::GetCount failed: {e}"))?
    };

    let mut devices = Vec::with_capacity(count as usize);
    for idx in 0..count {
        // SAFETY: `idx < count` is within bounds of `collection`.
        let device = match unsafe { collection.Item(idx) } {
            Ok(d) => d,
            Err(_) => continue,
        };
        let Ok(id) = get_device_id(&device) else {
            continue;
        };
        let name = get_device_friendly_name(&device).unwrap_or_else(|| id.clone());
        let is_default = default_id == Some(id.as_str());
        devices.push(DeviceInfo {
            id,
            name,
            is_default,
        });
    }

    Ok(devices)
}

fn get_device_id(device: &IMMDevice) -> Result<String, String> {
    // SAFETY: `GetId` returns a `CoTaskMemAlloc`-allocated UTF-16 `PWSTR` freed via `CoTaskMemBox`.
    let raw_id: PWSTR = unsafe {
        device
            .GetId()
            .map_err(|e| format!("IMMDevice::GetId failed: {e}"))?
    };
    let id_box = CoTaskMemBox::new(raw_id.0)
        .ok_or_else(|| "IMMDevice::GetId returned null string".to_string())?;
    // SAFETY: `id_box.as_ptr()` is a valid null-terminated UTF-16 string allocated by `GetId`.
    unsafe {
        PWSTR(id_box.as_ptr() as *mut u16)
            .to_string()
            .map_err(|e| format!("Failed decoding WASAPI device ID UTF-16: {e}"))
    }
}

fn get_device_friendly_name(device: &IMMDevice) -> Option<String> {
    // SAFETY: `OpenPropertyStore(STGM_READ)` returns a read-only `IPropertyStore`.
    let store = unsafe { device.OpenPropertyStore(STGM_READ).ok()? };
    // SAFETY: `GetValue(&PKEY_Device_FriendlyName)` returns an owned `PROPVARIANT` whose `Drop` clears it.
    let prop = unsafe { store.GetValue(&PKEY_Device_FriendlyName).ok()? };
    let name = prop.to_string();
    if name.trim().is_empty() {
        None
    } else {
        Some(name)
    }
}

fn parse_wave_format(fmt_ptr: *const WAVEFORMATEX) -> Result<StreamFormat, String> {
    // SAFETY: `fmt_ptr` is non-null and points to a valid `WAVEFORMATEX` from `GetMixFormat`.
    let base = unsafe { ptr::read_unaligned(fmt_ptr) };
    let format_tag = u32::from(base.wFormatTag);
    let channels = base.nChannels;
    let sample_rate = base.nSamplesPerSec;
    let bits = base.wBitsPerSample;
    let cb_size = base.cbSize;

    if channels == 0 || sample_rate == 0 {
        return Err(format!(
            "Invalid WASAPI mix format: channels={channels}, sample_rate={sample_rate}"
        ));
    }

    let sample_format = if format_tag == WAVE_FORMAT_IEEE_FLOAT {
        if bits == 32 {
            SampleFormat::Float32
        } else {
            return Err(format!("Unsupported IEEE_FLOAT bit depth: {bits}"));
        }
    } else if format_tag == WAVE_FORMAT_PCM {
        match bits {
            16 => SampleFormat::Int16,
            24 => SampleFormat::Int24Packed,
            32 => SampleFormat::Int32,
            _ => return Err(format!("Unsupported PCM bit depth: {bits}")),
        }
    } else if format_tag == WAVE_FORMAT_EXTENSIBLE {
        // SAFETY: When `wFormatTag == WAVE_FORMAT_EXTENSIBLE` and `cbSize >= 22`, WASAPI guarantees
        // the buffer is a full `WAVEFORMATEXTENSIBLE` struct.
        if usize::from(cb_size) < 22 {
            return Err(format!("Truncated WAVEFORMATEXTENSIBLE: cbSize={cb_size}"));
        }
        let ext = unsafe { ptr::read_unaligned(fmt_ptr.cast::<WAVEFORMATEXTENSIBLE>()) };
        let sub_format: GUID = ext.SubFormat;
        // SAFETY: `Samples.wValidBitsPerSample` is always valid for PCM/float extensible formats.
        let valid_bits = unsafe { ext.Samples.wValidBitsPerSample };

        if sub_format == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT {
            if bits == 32 {
                SampleFormat::Float32
            } else {
                return Err(format!(
                    "Unsupported extensible IEEE_FLOAT bit depth: {bits}"
                ));
            }
        } else if sub_format == KSDATAFORMAT_SUBTYPE_PCM {
            match (bits, valid_bits) {
                (16, _) => SampleFormat::Int16,
                (24, _) => SampleFormat::Int24Packed,
                (32, 24) => SampleFormat::Int24In32,
                (32, _) => SampleFormat::Int32,
                _ => {
                    return Err(format!(
                        "Unsupported extensible PCM bit depth: bits={bits}, valid={valid_bits}"
                    ));
                }
            }
        } else {
            return Err(format!(
                "Unsupported WAVEFORMATEXTENSIBLE subformat: {sub_format:?}"
            ));
        }
    } else {
        return Err(format!("Unsupported WAVEFORMATEX tag: 0x{format_tag:04x}"));
    };

    let stream_format = StreamFormat {
        sample_rate,
        channels,
        sample_format,
    };
    let block_align = usize::from(base.nBlockAlign);
    if block_align != stream_format.bytes_per_frame() {
        return Err(format!(
            "Unexpected WAVEFORMATEX nBlockAlign={block_align} (expected {})",
            stream_format.bytes_per_frame()
        ));
    }

    Ok(stream_format)
}
