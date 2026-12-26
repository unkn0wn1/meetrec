use std::collections::VecDeque;

use crate::protocol::CaptureMode;

const SOFT_LIMIT_THRESHOLD: f32 = 0.85;
const SOFT_LIMIT_CEILING: f32 = 0.98;
const SOFT_LIMIT_HEADROOM: f32 = SOFT_LIMIT_CEILING - SOFT_LIMIT_THRESHOLD;

/// Supported PCM/float sample encodings from WASAPI mix formats.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SampleFormat {
    /// 32-bit IEEE floating point (`WAVE_FORMAT_IEEE_FLOAT`).
    Float32,
    /// 16-bit signed little-endian integer PCM.
    Int16,
    /// 24-bit signed little-endian integer PCM packed into 3 bytes per sample.
    Int24Packed,
    /// 24-bit valid signed integer PCM stored in the upper 24 bits of a 32-bit LE container.
    Int24In32,
    /// 32-bit signed little-endian integer PCM.
    Int32,
}

impl SampleFormat {
    pub fn bytes_per_sample(self) -> usize {
        match self {
            SampleFormat::Float32 | SampleFormat::Int24In32 | SampleFormat::Int32 => 4,
            SampleFormat::Int16 => 2,
            SampleFormat::Int24Packed => 3,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct StreamFormat {
    pub sample_rate: u32,
    pub channels: u16,
    pub sample_format: SampleFormat,
}

impl StreamFormat {
    pub fn bytes_per_frame(self) -> usize {
        self.sample_format.bytes_per_sample() * usize::from(self.channels)
    }
}

/// Decodes interleaved little-endian audio bytes into normalized mono `f32` samples.
///
/// Multi-channel streams (stereo, 5.1, 7.1, etc.) are evenly averaged down to mono.
pub fn decode_to_mono_f32(bytes: &[u8], fmt: &StreamFormat, out: &mut Vec<f32>) {
    out.clear();
    let channels = usize::from(fmt.channels);
    if channels == 0 {
        return;
    }
    let frame_bytes = fmt.bytes_per_frame();
    if frame_bytes == 0 || bytes.len() < frame_bytes {
        return;
    }

    let frame_count = bytes.len() / frame_bytes;
    let inv_channels = 1.0_f32 / (channels as f32);
    let bps = fmt.sample_format.bytes_per_sample();
    out.reserve(frame_count);

    for frame in bytes.chunks_exact(frame_bytes) {
        let mut sum = 0.0_f32;
        for sample_bytes in frame.chunks_exact(bps) {
            let s = match fmt.sample_format {
                SampleFormat::Float32 => {
                    let v = f32::from_le_bytes([
                        sample_bytes[0],
                        sample_bytes[1],
                        sample_bytes[2],
                        sample_bytes[3],
                    ]);
                    if v.is_finite() {
                        v
                    } else {
                        0.0
                    }
                }
                SampleFormat::Int16 => {
                    let v = i16::from_le_bytes([sample_bytes[0], sample_bytes[1]]);
                    f32::from(v) / 32_768.0_f32
                }
                SampleFormat::Int24Packed => {
                    // Sign-extend 24-bit signed little-endian integer into i32.
                    let sign_ext = if (sample_bytes[2] & 0x80) != 0 {
                        0xFF
                    } else {
                        0x00
                    };
                    let v = i32::from_le_bytes([
                        sample_bytes[0],
                        sample_bytes[1],
                        sample_bytes[2],
                        sign_ext,
                    ]);
                    (v as f32) / 8_388_608.0_f32
                }
                SampleFormat::Int24In32 => {
                    // Windows WAVEFORMATEXTENSIBLE left-justifies 24 valid bits in 32-bit container.
                    let raw = i32::from_le_bytes([
                        sample_bytes[0],
                        sample_bytes[1],
                        sample_bytes[2],
                        sample_bytes[3],
                    ]);
                    let v = raw >> 8;
                    (v as f32) / 8_388_608.0_f32
                }
                SampleFormat::Int32 => {
                    let v = i32::from_le_bytes([
                        sample_bytes[0],
                        sample_bytes[1],
                        sample_bytes[2],
                        sample_bytes[3],
                    ]);
                    (v as f64 / 2_147_483_648.0_f64) as f32
                }
            };
            sum += s;
        }
        out.push(sum * inv_channels);
    }
}

/// Stateful cubic Hermite (Catmull-Rom) resampler for click-free arbitrary rate conversion.
///
/// Supports seamless streaming across arbitrary packet boundaries (including 8 kHz / 16 kHz
/// Bluetooth HFP, 44.1 kHz, 48 kHz, and 96 kHz -> 48 kHz).
#[derive(Debug, Clone)]
pub struct Resampler {
    in_rate: u32,
    out_rate: u32,
    step: f64,
    phase: f64,
    /// Trailing 4-sample history window carried across buffer boundaries: [y_{-2}, y_{-1}, y_0, y_1].
    history: VecDeque<f32>,
    initialized: bool,
}

impl Resampler {
    pub fn new(in_rate: u32, out_rate: u32) -> Self {
        let in_rate = in_rate.max(1);
        let out_rate = out_rate.max(1);
        Self {
            in_rate,
            out_rate,
            step: f64::from(in_rate) / f64::from(out_rate),
            phase: 0.0,
            history: VecDeque::with_capacity(8),
            initialized: false,
        }
    }

    pub fn in_rate(&self) -> u32 {
        self.in_rate
    }

    pub fn out_rate(&self) -> u32 {
        self.out_rate
    }

    pub fn reset(&mut self, new_in_rate: u32) {
        let new_in_rate = new_in_rate.max(1);
        self.in_rate = new_in_rate;
        self.step = f64::from(new_in_rate) / f64::from(self.out_rate);
        self.phase = 0.0;
        self.history.clear();
        self.initialized = false;
    }

    /// Resamples `input` mono samples into `out` (clearing `out` first).
    pub fn process(&mut self, input: &[f32], out: &mut Vec<f32>) {
        out.clear();
        if input.is_empty() {
            return;
        }

        if self.in_rate == self.out_rate {
            out.extend_from_slice(input);
            return;
        }

        if !self.initialized {
            // Seed one pre-sample so the first output sample interpolates cleanly from input[0].
            self.history.push_back(input[0]);
            self.phase = 1.0;
            self.initialized = true;
        }

        self.history.extend(input.iter().copied());

        let expected = ((input.len() as f64) / self.step).ceil() as usize + 2;
        out.reserve(expected);

        // We need indices [i-1, i, i+1, i+2] in `self.history` for cubic Hermite interpolation,
        // so stop once `floor(phase) + 2 >= history.len()`.
        while self.history.len() >= 4 {
            let idx = self.phase.floor() as usize;
            if idx + 2 >= self.history.len() {
                break;
            }
            let frac = (self.phase - (idx as f64)) as f32;
            let y0 = self.history[idx - 1];
            let y1 = self.history[idx];
            let y2 = self.history[idx + 1];
            let y3 = self.history[idx + 2];
            out.push(cubic_hermite(y0, y1, y2, y3, frac));
            self.phase += self.step;
        }

        // Discard already-consumed samples while retaining `idx - 1` as the new index 0.
        let consumed = (self.phase.floor() as usize).saturating_sub(1);
        if consumed > 0 {
            let drop_count = consumed.min(self.history.len());
            self.history.drain(..drop_count);
            self.phase -= drop_count as f64;
        }
    }
}

#[inline]
fn cubic_hermite(y0: f32, y1: f32, y2: f32, y3: f32, t: f32) -> f32 {
    let c0 = y1;
    let c1 = 0.5 * (y2 - y0);
    let c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
    let c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
    ((c3 * t + c2) * t + c1) * t + c0
}

/// C1-continuous soft limiter with a gentle `tanh` knee above `0.85` and ceiling at `0.98`.
///
/// Signals within `[-0.85, 0.85]` pass through bit-transparent with zero coloration.
#[inline]
pub fn soft_limit(sample: f32) -> f32 {
    if !sample.is_finite() {
        return 0.0;
    }
    let abs = sample.abs();
    if abs <= SOFT_LIMIT_THRESHOLD {
        return sample;
    }
    let excess = (abs - SOFT_LIMIT_THRESHOLD) / SOFT_LIMIT_HEADROOM;
    let limited = SOFT_LIMIT_THRESHOLD + SOFT_LIMIT_HEADROOM * excess.tanh();
    limited.copysign(sample)
}

/// Converts a normalized `f32` sample to signed 16-bit PCM with soft limiting.
#[inline]
pub fn f32_to_i16(sample: f32) -> i16 {
    let limited = soft_limit(sample);
    (limited * 32_767.0_f32).round().clamp(-32_768.0, 32_767.0) as i16
}

/// Accumulates RMS and peak level telemetry over a reporting window.
#[derive(Debug, Clone, Default)]
pub struct LevelMeter {
    sum_sq: f64,
    peak: f32,
    count: u64,
}

impl LevelMeter {
    pub fn push_sample(&mut self, sample: f32) {
        let clamped = if sample.is_finite() {
            sample.clamp(-1.0, 1.0)
        } else {
            0.0
        };
        let abs = clamped.abs();
        if abs > self.peak {
            self.peak = abs;
        }
        self.sum_sq += f64::from(clamped) * f64::from(clamped);
        self.count += 1;
    }

    pub fn push_slice(&mut self, samples: &[f32]) {
        for &s in samples {
            self.push_sample(s);
        }
    }

    /// Returns `(rms, peak)` clamped to `0.0..=1.0` and resets the window accumulators.
    pub fn take(&mut self) -> (f32, f32) {
        if self.count == 0 {
            return (0.0, 0.0);
        }
        let rms = ((self.sum_sq / (self.count as f64)).sqrt() as f32).clamp(0.0, 1.0);
        let peak = self.peak.clamp(0.0, 1.0);
        self.sum_sq = 0.0;
        self.peak = 0.0;
        self.count = 0;
        (round4(rms), round4(peak))
    }
}

/// Bounded jitter/drift FIFO for a single audio channel.
///
/// Caps latency and clock skew over multi-hour sessions by trimming oldest excess frames
/// if a faster hardware clock outruns the output clock beyond `max_frames`.
#[derive(Debug, Clone)]
pub struct ChannelRing {
    buf: VecDeque<f32>,
    max_frames: usize,
    trim_target_frames: usize,
    dropped_frames: u64,
}

impl ChannelRing {
    pub fn new(sample_rate: u32) -> Self {
        // Allow up to 240 ms of jitter buffering; trim back to 80 ms if clock drift exceeds cap.
        let max_frames = ((sample_rate as usize) * 240 / 1000).max(1024);
        let trim_target_frames = ((sample_rate as usize) * 80 / 1000).max(512);
        Self {
            buf: VecDeque::with_capacity(max_frames + 1024),
            max_frames,
            trim_target_frames,
            dropped_frames: 0,
        }
    }

    pub fn push(&mut self, samples: &[f32]) {
        self.buf.extend(samples.iter().copied());
        if self.buf.len() > self.max_frames {
            let excess = self.buf.len() - self.trim_target_frames;
            self.buf.drain(..excess);
            self.dropped_frames += excess as u64;
        }
    }

    pub fn len(&self) -> usize {
        self.buf.len()
    }

    pub fn is_empty(&self) -> bool {
        self.buf.is_empty()
    }

    pub fn dropped_frames(&self) -> u64 {
        self.dropped_frames
    }

    pub fn pop_or_silence(&mut self) -> f32 {
        self.buf.pop_front().unwrap_or(0.0)
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LevelsSnapshot {
    pub mic_rms: f32,
    pub sys_rms: f32,
    pub mic_peak: f32,
    pub sys_peak: f32,
    pub written_sec: f64,
}

/// Clock-synchronized dual-track (L=mic, R=system) or mono (mic-only) PCM mixer.
///
/// Pacing output to a continuous 48 kHz tick clock guarantees that WASAPI loopback silence
/// (where `GetBuffer` delivers zero packets) is padded with exact `0.0` silence on the Right
/// channel without stalling or drifting relative to the Left microphone channel.
#[derive(Debug)]
pub struct DualTrackMixer {
    mode: CaptureMode,
    sample_rate: u32,
    mic_ring: ChannelRing,
    sys_ring: ChannelRing,
    mic_meter: LevelMeter,
    sys_meter: LevelMeter,
    total_frames_written: u64,
}

impl DualTrackMixer {
    pub fn new(mode: CaptureMode, sample_rate: u32) -> Self {
        let sample_rate = sample_rate.max(1);
        Self {
            mode,
            sample_rate,
            mic_ring: ChannelRing::new(sample_rate),
            sys_ring: ChannelRing::new(sample_rate),
            mic_meter: LevelMeter::default(),
            sys_meter: LevelMeter::default(),
            total_frames_written: 0,
        }
    }

    pub fn push_mic(&mut self, samples: &[f32]) {
        self.mic_ring.push(samples);
    }

    pub fn push_sys(&mut self, samples: &[f32]) {
        if self.mode == CaptureMode::DualTrack {
            self.sys_ring.push(samples);
        }
    }

    pub fn pending_frames(&self) -> usize {
        match self.mode {
            CaptureMode::DualTrack => self.mic_ring.len().max(self.sys_ring.len()),
            CaptureMode::MicOnly => self.mic_ring.len(),
        }
    }

    pub fn mic_buffered_frames(&self) -> usize {
        self.mic_ring.len()
    }

    pub fn sys_buffered_frames(&self) -> usize {
        self.sys_ring.len()
    }

    pub fn written_sec(&self) -> f64 {
        round3(self.total_frames_written as f64 / f64::from(self.sample_rate))
    }

    pub fn total_frames_written(&self) -> u64 {
        self.total_frames_written
    }

    /// Drains exactly `frame_count` synchronized frames, padding empty rings with `0.0` silence,
    /// updating level meters, and writing `s16le` PCM bytes into `pcm_out` (clearing it first).
    pub fn drain_tick(&mut self, frame_count: usize, pcm_out: &mut Vec<u8>) {
        pcm_out.clear();
        let channels = usize::from(self.mode.channels());
        pcm_out.reserve(frame_count * channels * 2);

        match self.mode {
            CaptureMode::DualTrack => {
                for _ in 0..frame_count {
                    let mic = self.mic_ring.pop_or_silence();
                    let sys = self.sys_ring.pop_or_silence();
                    self.mic_meter.push_sample(mic);
                    self.sys_meter.push_sample(sys);
                    pcm_out.extend_from_slice(&f32_to_i16(mic).to_le_bytes());
                    pcm_out.extend_from_slice(&f32_to_i16(sys).to_le_bytes());
                }
            }
            CaptureMode::MicOnly => {
                for _ in 0..frame_count {
                    let mic = self.mic_ring.pop_or_silence();
                    self.mic_meter.push_sample(mic);
                    pcm_out.extend_from_slice(&f32_to_i16(mic).to_le_bytes());
                }
            }
        }

        self.total_frames_written += frame_count as u64;
    }

    pub fn take_levels(&mut self) -> LevelsSnapshot {
        let (mic_rms, mic_peak) = self.mic_meter.take();
        let (sys_rms, sys_peak) = if self.mode == CaptureMode::DualTrack {
            self.sys_meter.take()
        } else {
            (0.0, 0.0)
        };
        LevelsSnapshot {
            mic_rms,
            sys_rms,
            mic_peak,
            sys_peak,
            written_sec: self.written_sec(),
        }
    }
}

#[inline]
fn round4(v: f32) -> f32 {
    (v * 10_000.0).round() / 10_000.0
}

#[inline]
fn round3(v: f64) -> f64 {
    (v * 1_000.0).round() / 1_000.0
}

#[cfg(test)]
mod tests {
    use std::f64::consts::TAU;

    use super::*;

    fn sine_wave(freq_hz: f64, sample_rate: u32, frames: usize, amp: f32) -> Vec<f32> {
        (0..frames)
            .map(|i| {
                let t = (i as f64) / f64::from(sample_rate);
                (TAU * freq_hz * t).sin() as f32 * amp
            })
            .collect()
    }

    #[test]
    fn decodes_f32_i16_i24_i24in32_i32_and_multichannel_to_mono() {
        let mut out = Vec::new();

        // Float32 stereo -> mono average.
        let mut bytes = Vec::new();
        bytes.extend_from_slice(&0.5_f32.to_le_bytes());
        bytes.extend_from_slice(&(-0.25_f32).to_le_bytes());
        let fmt = StreamFormat {
            sample_rate: 48_000,
            channels: 2,
            sample_format: SampleFormat::Float32,
        };
        decode_to_mono_f32(&bytes, &fmt, &mut out);
        assert_eq!(out.len(), 1);
        assert!((out[0] - 0.125).abs() < 1e-6);

        // Int16 6-channel (5.1) -> mono average.
        let mut bytes16 = Vec::new();
        for v in [16_384_i16, 16_384, 0, 0, 0, 0] {
            bytes16.extend_from_slice(&v.to_le_bytes());
        }
        let fmt16 = StreamFormat {
            sample_rate: 48_000,
            channels: 6,
            sample_format: SampleFormat::Int16,
        };
        decode_to_mono_f32(&bytes16, &fmt16, &mut out);
        assert_eq!(out.len(), 1);
        assert!((out[0] - (1.0 / 6.0)).abs() < 1e-4);

        // Int24 packed: +0.5 (0x400000) and -0.5 (0xC00000).
        let bytes24 = [0x00, 0x00, 0x40, 0x00, 0x00, 0xC0];
        let fmt24 = StreamFormat {
            sample_rate: 48_000,
            channels: 1,
            sample_format: SampleFormat::Int24Packed,
        };
        decode_to_mono_f32(&bytes24, &fmt24, &mut out);
        assert_eq!(out.len(), 2);
        assert!((out[0] - 0.5).abs() < 1e-6);
        assert!((out[1] + 0.5).abs() < 1e-6);

        // Int24In32 (left-justified 24 bits in 32-bit container): +0.5 -> 0x40000000.
        let mut bytes24_32 = Vec::new();
        bytes24_32.extend_from_slice(&(0x4000_0000_i32).to_le_bytes());
        bytes24_32.extend_from_slice(&(-0x4000_0000_i32).to_le_bytes());
        let fmt24_32 = StreamFormat {
            sample_rate: 48_000,
            channels: 1,
            sample_format: SampleFormat::Int24In32,
        };
        decode_to_mono_f32(&bytes24_32, &fmt24_32, &mut out);
        assert_eq!(out.len(), 2);
        assert!((out[0] - 0.5).abs() < 1e-6);
        assert!((out[1] + 0.5).abs() < 1e-6);

        // Int32 mono: +0.5 (0x40000000) and -0.5 (-0x40000000).
        let mut bytes32 = Vec::new();
        bytes32.extend_from_slice(&(0x4000_0000_i32).to_le_bytes());
        bytes32.extend_from_slice(&(-0x4000_0000_i32).to_le_bytes());
        let fmt32 = StreamFormat {
            sample_rate: 48_000,
            channels: 1,
            sample_format: SampleFormat::Int32,
        };
        decode_to_mono_f32(&bytes32, &fmt32, &mut out);
        assert_eq!(out.len(), 2);
        assert!((out[0] - 0.5).abs() < 1e-6);
        assert!((out[1] + 0.5).abs() < 1e-6);
    }

    #[test]
    fn resamples_common_wasapi_and_bluetooth_rates_to_48khz() {
        let rates = [8_000_u32, 16_000, 44_100, 48_000, 96_000];
        let freq_hz = 440.0;
        let duration_sec = 0.5;

        for in_rate in rates {
            let total_in = ((f64::from(in_rate)) * duration_sec) as usize;
            let input = sine_wave(freq_hz, in_rate, total_in, 0.7);
            let mut resampler = Resampler::new(in_rate, 48_000);
            let mut all_out = Vec::new();
            let mut chunk_out = Vec::new();

            // Feed in uneven chunks (137 samples) to exercise boundary continuity.
            for chunk in input.chunks(137) {
                resampler.process(chunk, &mut chunk_out);
                all_out.extend_from_slice(&chunk_out);
            }

            let expected_len = (48_000.0 * duration_sec) as usize;
            let len_diff = all_out.len().abs_diff(expected_len);
            assert!(
                len_diff <= 20,
                "rate {in_rate}: expected ~{expected_len} samples, got {}",
                all_out.len()
            );

            // Check interior waveform accuracy against analytic 440 Hz sine wave at 48 kHz.
            let mut max_err = 0.0_f32;
            let start = 200;
            let end = all_out.len() - 200;
            for (i, &sample) in all_out[start..end].iter().enumerate() {
                let idx = start + i;
                let expected = (TAU * freq_hz * (idx as f64) / 48_000.0).sin() as f32 * 0.7;
                let err = (sample - expected).abs();
                if err > max_err {
                    max_err = err;
                }
            }
            // At 8 kHz input, 440 Hz is ~11% of Nyquist; Hermite interpolation keeps error < 0.015.
            let tolerance = if in_rate == 8_000 { 0.015 } else { 0.005 };
            assert!(
                max_err < tolerance,
                "rate {in_rate}: max waveform error {max_err} exceeded {tolerance}"
            );
        }
    }

    #[test]
    fn dual_track_packing_has_zero_bleed_and_pads_loopback_silence() {
        let mut mixer = DualTrackMixer::new(CaptureMode::DualTrack, 48_000);
        let mic_tone = vec![0.5_f32; 960];
        mixer.push_mic(&mic_tone);
        // Push nothing into loopback (simulates WASAPI loopback delivering zero packets when idle).

        let mut pcm = Vec::new();
        mixer.drain_tick(960, &mut pcm);
        assert_eq!(pcm.len(), 960 * 2 * 2);

        for i in 0..960 {
            let frame = &pcm[i * 4..(i + 1) * 4];
            let left = i16::from_le_bytes([frame[0], frame[1]]);
            let right = i16::from_le_bytes([frame[2], frame[3]]);
            assert!(
                (left - 16_384).abs() <= 1,
                "left channel should carry mic (~16384), got {left}"
            );
            assert_eq!(right, 0, "right channel must be exact silence when idle");
        }

        // Now push system audio only (mic silent) to confirm zero reverse bleed.
        let sys_tone = vec![-0.25_f32; 960];
        mixer.push_sys(&sys_tone);
        mixer.drain_tick(960, &mut pcm);

        for i in 0..960 {
            let frame = &pcm[i * 4..(i + 1) * 4];
            let left = i16::from_le_bytes([frame[0], frame[1]]);
            let right = i16::from_le_bytes([frame[2], frame[3]]);
            assert_eq!(left, 0, "left channel must be exact silence");
            assert!(
                (right + 8_192).abs() <= 1,
                "right channel should carry system (~-8192), got {right}"
            );
        }
    }

    #[test]
    fn bounded_drift_over_multi_minute_simulation() {
        // Simulate 5 minutes (15,000 ticks of 20 ms at 48 kHz = 960 frames/tick)
        // where the mic runs +0.5% fast (965 frames/tick) and render runs at 960 frames/tick.
        let mut mixer = DualTrackMixer::new(CaptureMode::DualTrack, 48_000);
        let fast_mic = vec![0.1_f32; 965];
        let nominal_sys = vec![0.2_f32; 960];
        let mut pcm = Vec::new();

        for _ in 0..15_000 {
            mixer.push_mic(&fast_mic);
            mixer.push_sys(&nominal_sys);
            mixer.drain_tick(960, &mut pcm);
        }

        assert_eq!(mixer.total_frames_written(), 15_000 * 960);
        assert!((mixer.written_sec() - 300.0).abs() < 1e-3);
        // Even with +0.5% skew over 5 minutes (+1.5s raw drift), ring cap bounds latency < 240 ms.
        assert!(
            mixer.mic_buffered_frames() <= 48_000 * 240 / 1000,
            "mic drift buffer exceeded cap: {}",
            mixer.mic_buffered_frames()
        );
        assert_eq!(mixer.sys_buffered_frames(), 0);
    }

    #[test]
    fn level_meter_accuracy_on_silence_sine_and_clipped_inputs() {
        let mut meter = LevelMeter::default();

        // Silence.
        meter.push_slice(&vec![0.0_f32; 480]);
        assert_eq!(meter.take(), (0.0, 0.0));

        // Full-scale 1 kHz sine wave (exact integer cycles in 480 samples at 48 kHz).
        let sine = sine_wave(1_000.0, 48_000, 480, 1.0);
        meter.push_slice(&sine);
        let (rms, peak) = meter.take();
        assert!((rms - std::f32::consts::FRAC_1_SQRT_2).abs() < 0.002);
        assert!((peak - 1.0).abs() < 0.002);

        // Clipped input (> 1.0) must clamp telemetry cleanly to 1.0.
        meter.push_slice(&[2.5, -3.0, 1.5, -2.0]);
        let (rms_clip, peak_clip) = meter.take();
        assert_eq!(rms_clip, 1.0);
        assert_eq!(peak_clip, 1.0);
    }

    #[test]
    fn soft_limiter_is_transparent_below_knee_and_bounded_above() {
        assert_eq!(soft_limit(0.0), 0.0);
        assert_eq!(soft_limit(0.5), 0.5);
        assert_eq!(soft_limit(-0.85), -0.85);
        assert_eq!(soft_limit(f32::NAN), 0.0);

        let loud = soft_limit(5.0);
        assert!(loud > 0.85 && loud <= SOFT_LIMIT_CEILING);
        let loud_neg = soft_limit(-5.0);
        assert!((-SOFT_LIMIT_CEILING..-0.85).contains(&loud_neg));
    }

    #[test]
    fn resampler_resets_cleanly_for_bluetooth_rate_switches() {
        let mut resampler = Resampler::new(16_000, 48_000);
        assert_eq!(resampler.in_rate(), 16_000);
        assert_eq!(resampler.out_rate(), 48_000);

        let hfp = sine_wave(440.0, 16_000, 1_600, 0.5);
        let mut out = Vec::new();
        resampler.process(&hfp, &mut out);
        assert!(out.len().abs_diff(4_800) <= 10);

        // Hot-swap to A2DP 48 kHz passthrough.
        resampler.reset(48_000);
        assert_eq!(resampler.in_rate(), 48_000);
        let a2dp = sine_wave(440.0, 48_000, 960, 0.5);
        resampler.process(&a2dp, &mut out);
        assert_eq!(out, a2dp);
    }

    #[test]
    fn mixer_mic_only_mode_and_levels_snapshot() {
        let mut mixer = DualTrackMixer::new(CaptureMode::MicOnly, 48_000);
        let mic = sine_wave(1_000.0, 48_000, 960, 0.5);
        mixer.push_mic(&mic);
        mixer.push_sys(&[0.9; 960]); // Ignored in mic-only mode.
        assert_eq!(mixer.pending_frames(), 960);

        let mut pcm = Vec::new();
        mixer.drain_tick(960, &mut pcm);
        assert_eq!(pcm.len(), 960 * 2);

        let snap = mixer.take_levels();
        assert!((snap.mic_peak - 0.5).abs() < 0.005);
        assert!((snap.mic_rms - (0.5 * std::f32::consts::FRAC_1_SQRT_2)).abs() < 0.005);
        assert_eq!(snap.sys_rms, 0.0);
        assert_eq!(snap.sys_peak, 0.0);
        assert!((snap.written_sec - 0.02).abs() < 1e-4);
    }
}
