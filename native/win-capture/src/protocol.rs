use serde::{Deserialize, Serialize};

pub const DEFAULT_SAMPLE_RATE: u32 = 48_000;
pub const MIN_SAMPLE_RATE: u32 = 8_000;
pub const MAX_SAMPLE_RATE: u32 = 192_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RunMode {
    ListDevices,
    PcmStdout,
    ProbeOnly,
    Help,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum CaptureMode {
    #[serde(rename = "dual-track")]
    DualTrack,
    #[serde(rename = "mic-only")]
    MicOnly,
}

impl CaptureMode {
    pub fn channels(self) -> u16 {
        match self {
            CaptureMode::DualTrack => 2,
            CaptureMode::MicOnly => 1,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum DeviceRole {
    Mic,
    Render,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CliArgs {
    pub run_mode: RunMode,
    pub capture_mode: CaptureMode,
    pub mic_id: Option<String>,
    pub render_id: Option<String>,
    pub sample_rate: u32,
}

impl CliArgs {
    pub fn parse<I, S>(args: I) -> Result<Self, String>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<str>,
    {
        let items: Vec<String> = args.into_iter().map(|s| s.as_ref().to_string()).collect();
        let mut run_mode: Option<RunMode> = None;
        let mut capture_mode: Option<CaptureMode> = None;
        let mut mic_id: Option<String> = None;
        let mut render_id: Option<String> = None;
        let mut sample_rate = DEFAULT_SAMPLE_RATE;

        let mut i = 0;
        while i < items.len() {
            let arg = items[i].as_str();
            match arg {
                "-h" | "--help" => {
                    return Ok(Self {
                        run_mode: RunMode::Help,
                        capture_mode: CaptureMode::DualTrack,
                        mic_id: None,
                        render_id: None,
                        sample_rate: DEFAULT_SAMPLE_RATE,
                    });
                }
                "--list-devices" => set_run_mode(&mut run_mode, RunMode::ListDevices)?,
                "--pcm-stdout" => set_run_mode(&mut run_mode, RunMode::PcmStdout)?,
                "--probe-only" => set_run_mode(&mut run_mode, RunMode::ProbeOnly)?,
                "--dual-track" => set_capture_mode(&mut capture_mode, CaptureMode::DualTrack)?,
                "--mic-only" => set_capture_mode(&mut capture_mode, CaptureMode::MicOnly)?,
                "--mic-id" => {
                    i += 1;
                    let value = items
                        .get(i)
                        .ok_or_else(|| "--mic-id requires an endpoint ID value".to_string())?;
                    mic_id = Some(parse_non_empty("--mic-id", value)?);
                }
                "--render-id" => {
                    i += 1;
                    let value = items
                        .get(i)
                        .ok_or_else(|| "--render-id requires an endpoint ID value".to_string())?;
                    render_id = Some(parse_non_empty("--render-id", value)?);
                }
                "--sample-rate" => {
                    i += 1;
                    let value = items
                        .get(i)
                        .ok_or_else(|| "--sample-rate requires a sample rate in Hz".to_string())?;
                    sample_rate = parse_sample_rate(value)?;
                }
                _ if arg.starts_with("--mic-id=") => {
                    let value = &arg["--mic-id=".len()..];
                    mic_id = Some(parse_non_empty("--mic-id", value)?);
                }
                _ if arg.starts_with("--render-id=") => {
                    let value = &arg["--render-id=".len()..];
                    render_id = Some(parse_non_empty("--render-id", value)?);
                }
                _ if arg.starts_with("--sample-rate=") => {
                    let value = &arg["--sample-rate=".len()..];
                    sample_rate = parse_sample_rate(value)?;
                }
                unknown => {
                    return Err(format!("Unknown argument: {unknown}"));
                }
            }
            i += 1;
        }

        let run_mode = run_mode.ok_or_else(|| {
            "Missing required mode flag: specify --list-devices, --pcm-stdout, or --probe-only"
                .to_string()
        })?;

        Ok(Self {
            run_mode,
            capture_mode: capture_mode.unwrap_or(CaptureMode::DualTrack),
            mic_id,
            render_id,
            sample_rate,
        })
    }
}

fn set_run_mode(slot: &mut Option<RunMode>, next: RunMode) -> Result<(), String> {
    if let Some(prev) = *slot {
        if prev != next {
            return Err(
                "Conflicting mode flags: specify only one of --list-devices, --pcm-stdout, or --probe-only"
                    .to_string(),
            );
        }
    }
    *slot = Some(next);
    Ok(())
}

fn set_capture_mode(slot: &mut Option<CaptureMode>, next: CaptureMode) -> Result<(), String> {
    if let Some(prev) = *slot {
        if prev != next {
            return Err(
                "Conflicting track flags: cannot combine --dual-track with --mic-only".to_string(),
            );
        }
    }
    *slot = Some(next);
    Ok(())
}

fn parse_non_empty(flag: &str, value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    if trimmed.is_empty() {
        return Err(format!("{flag} value must not be empty"));
    }
    Ok(trimmed.to_string())
}

fn parse_sample_rate(value: &str) -> Result<u32, String> {
    let rate: u32 = value
        .trim()
        .parse()
        .map_err(|_| format!("Invalid --sample-rate value: {value}"))?;
    if !(MIN_SAMPLE_RATE..=MAX_SAMPLE_RATE).contains(&rate) {
        return Err(format!(
            "--sample-rate must be between {MIN_SAMPLE_RATE} and {MAX_SAMPLE_RATE} Hz (got {rate})"
        ));
    }
    Ok(rate)
}

pub fn usage_text() -> &'static str {
    "meetrec-capture — Native Windows WASAPI mic + loopback audio sidecar

USAGE:
  meetrec-capture --list-devices
  meetrec-capture --pcm-stdout [--dual-track | --mic-only] [--mic-id <id>] [--render-id <id>] [--sample-rate <hz>]
  meetrec-capture --probe-only [--dual-track | --mic-only] [--mic-id <id>] [--render-id <id>] [--sample-rate <hz>]

OPTIONS:
  --list-devices         Print active WASAPI capture/render devices as JSON on stdout and exit
  --pcm-stdout           Stream continuous s16le PCM to stdout (48000 Hz default; L=mic, R=loopback)
  --probe-only           Capture and emit live level JSONL on stderr without writing PCM to stdout
  --dual-track           2-channel output: Left = local mic, Right = system render loopback (default)
  --mic-only             1-channel mono output from microphone only
  --mic-id <id>          Pin a specific WASAPI capture endpoint ID (omit to follow default)
  --render-id <id>       Pin a specific WASAPI render endpoint ID (omit to follow default)
  --sample-rate <hz>     Output PCM sample rate in Hz (default: 48000)
  -h, --help             Print this usage help and exit

CONTROL:
  Write a line containing 'q' to stdin (or close stdin) to flush and stop cleanly.
  Structured JSONL telemetry events are emitted on stderr."
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DeviceList {
    pub capture: Vec<DeviceInfo>,
    pub render: Vec<DeviceInfo>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum TelemetryEvent {
    #[serde(rename_all = "camelCase")]
    Started {
        mode: CaptureMode,
        sample_rate: u32,
        channels: u16,
        mic_name: String,
        render_name: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Levels {
        mic_rms: f32,
        sys_rms: f32,
        mic_peak: f32,
        sys_peak: f32,
        written_sec: f64,
    },
    #[serde(rename_all = "camelCase")]
    DeviceChanged { role: DeviceRole, name: String },
    #[serde(rename_all = "camelCase")]
    Warning { message: String },
    #[serde(rename_all = "camelCase")]
    Error { message: String },
    #[serde(rename_all = "camelCase")]
    Stopped { written_sec: f64 },
}

impl TelemetryEvent {
    pub fn to_json_line(&self) -> Result<String, serde_json::Error> {
        serde_json::to_string(self)
    }
}

/// Checks whether a stdin read indicates a graceful stop request (`q` or EOF).
pub fn is_stop_command(bytes_read: usize, line: &str) -> bool {
    bytes_read == 0 || line.contains('q') || line.contains('Q')
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_list_devices() {
        let args = CliArgs::parse(["--list-devices"]).expect("should parse");
        assert_eq!(args.run_mode, RunMode::ListDevices);
        assert_eq!(args.capture_mode, CaptureMode::DualTrack);
        assert_eq!(args.sample_rate, 48_000);
    }

    #[test]
    fn parses_pcm_stdout_defaults_and_overrides() {
        let args = CliArgs::parse([
            "--pcm-stdout",
            "--dual-track",
            "--mic-id",
            "{0.0.1.00000000}.{mic-1}",
            "--render-id={0.0.0.00000000}.{render-1}",
            "--sample-rate=44100",
        ])
        .expect("should parse");
        assert_eq!(args.run_mode, RunMode::PcmStdout);
        assert_eq!(args.capture_mode, CaptureMode::DualTrack);
        assert_eq!(args.mic_id.as_deref(), Some("{0.0.1.00000000}.{mic-1}"));
        assert_eq!(
            args.render_id.as_deref(),
            Some("{0.0.0.00000000}.{render-1}")
        );
        assert_eq!(args.sample_rate, 44_100);
    }

    #[test]
    fn parses_probe_only_mic_only() {
        let args = CliArgs::parse(["--probe-only", "--mic-only"]).expect("should parse");
        assert_eq!(args.run_mode, RunMode::ProbeOnly);
        assert_eq!(args.capture_mode, CaptureMode::MicOnly);
        assert_eq!(args.capture_mode.channels(), 1);
    }

    #[test]
    fn rejects_conflicting_or_missing_flags() {
        assert!(CliArgs::parse::<[&str; 0], &str>([]).is_err());
        assert!(CliArgs::parse(["--list-devices", "--pcm-stdout"]).is_err());
        assert!(CliArgs::parse(["--pcm-stdout", "--dual-track", "--mic-only"]).is_err());
        assert!(CliArgs::parse(["--pcm-stdout", "--sample-rate", "1000"]).is_err());
        assert!(CliArgs::parse(["--pcm-stdout", "--unknown"]).is_err());
        assert!(CliArgs::parse(["--pcm-stdout", "--mic-id", ""]).is_err());
    }

    #[test]
    fn device_list_json_round_trip() {
        let list = DeviceList {
            capture: vec![DeviceInfo {
                id: "mic-1".to_string(),
                name: "USB Microphone".to_string(),
                is_default: true,
            }],
            render: vec![DeviceInfo {
                id: "spk-1".to_string(),
                name: "Speakers (Realtek)".to_string(),
                is_default: true,
            }],
        };

        let json = serde_json::to_string(&list).expect("serialize device list");
        assert!(json.contains("\"isDefault\":true"));
        let decoded: DeviceList = serde_json::from_str(&json).expect("deserialize device list");
        assert_eq!(decoded, list);
    }

    #[test]
    fn telemetry_events_serialize_and_round_trip() {
        let events = vec![
            TelemetryEvent::Started {
                mode: CaptureMode::DualTrack,
                sample_rate: 48_000,
                channels: 2,
                mic_name: "Headset Mic".to_string(),
                render_name: Some("Headset Earphone".to_string()),
            },
            TelemetryEvent::Levels {
                mic_rms: 0.125,
                sys_rms: 0.25,
                mic_peak: 0.5,
                sys_peak: 0.75,
                written_sec: 12.3,
            },
            TelemetryEvent::DeviceChanged {
                role: DeviceRole::Render,
                name: "Bluetooth Headphones".to_string(),
            },
            TelemetryEvent::Warning {
                message: "Loopback endpoint temporarily unavailable".to_string(),
            },
            TelemetryEvent::Error {
                message: "No active microphone found".to_string(),
            },
            TelemetryEvent::Stopped { written_sec: 42.5 },
        ];

        for event in events {
            let line = event.to_json_line().expect("serialize telemetry");
            assert!(!line.contains('\n'), "JSONL line must be single-line");
            let parsed: TelemetryEvent =
                serde_json::from_str(&line).expect("deserialize telemetry");
            assert_eq!(parsed, event);
        }

        let started_line = TelemetryEvent::Started {
            mode: CaptureMode::DualTrack,
            sample_rate: 48_000,
            channels: 2,
            mic_name: "Mic".to_string(),
            render_name: Some("Speakers".to_string()),
        }
        .to_json_line()
        .unwrap();
        assert!(started_line.contains("\"type\":\"started\""));
        assert!(started_line.contains("\"mode\":\"dual-track\""));
        assert!(started_line.contains("\"sampleRate\":48000"));
        assert!(started_line.contains("\"micName\":\"Mic\""));
        assert!(started_line.contains("\"renderName\":\"Speakers\""));
    }

    #[test]
    fn detects_stdin_stop_commands() {
        assert!(is_stop_command(0, ""));
        assert!(is_stop_command(2, "q\n"));
        assert!(is_stop_command(3, "Q\r\n"));
        assert!(is_stop_command(5, "quit\n"));
        assert!(!is_stop_command(5, "ping\n"));
    }
}
