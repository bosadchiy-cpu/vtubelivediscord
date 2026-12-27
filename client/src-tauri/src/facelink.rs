//! VMC output for the built-in webcam tracker (port of Face Link's bridge/vmc.mjs).
//! The webview computes head angles and expression weights; this turns them into OSC bundles
//! and sends them over loopback UDP to VSeeFace (39540) and/or Avatar Link's own VMC receiver.

use rosc::{encoder, OscBundle, OscMessage, OscPacket, OscTime, OscType};
use serde::Deserialize;
use std::{net::UdpSocket, sync::OnceLock};

const MAX_DATAGRAM: usize = 1200;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Frame {
    angles: [f32; 3],
    blends: Vec<(String, f32)>,
    arms: bool,
    reverse_arms: bool,
    /// Webcam hand and torso tracking: local rotations [x, y, z, w] in Avatar Link's convention (see hands.js).
    /// With the torso, the neck and the head are here too, as they make up for its turn.
    #[serde(default)]
    bones: Vec<(String, [f32; 4])>,
}

fn quat([pitch, yaw, roll]: [f32; 3], gain: f32) -> [f32; 4] {
    // MediaPipe -> Unity, quaternion YXZ.
    let (x, y, z) = (-pitch * 0.5 * gain, yaw * 0.5 * gain, -roll * 0.5 * gain);
    let (a, b, c) = (x.cos(), y.cos(), z.cos());
    let (r, s, t) = (x.sin(), y.sin(), z.sin());
    [r * b * c + a * s * t, a * s * c - r * b * t, a * b * t - r * s * c, a * b * c + r * s * t]
}

fn msg(addr: &str, args: Vec<OscType>) -> OscMessage {
    OscMessage { addr: addr.into(), args }
}

fn bone(name: &str, p: [f32; 3], q: [f32; 4]) -> OscMessage {
    let mut args = vec![OscType::String(name.into())];
    args.extend(p.iter().chain(&q).map(|v| OscType::Float(*v)));
    msg("/VMC/Ext/Bone/Pos", args)
}

fn bundle(content: Vec<OscPacket>) -> Vec<u8> {
    encoder::encode(&OscPacket::Bundle(OscBundle { timetag: OscTime { seconds: 0, fractional: 1 }, content })).unwrap_or_default()
}

/// One logical frame as one or more bundles, split only between messages, ending with Blend/Apply.
/// `full` = the Avatar Link receiver: arms are oriented for its VRM 0.x renderer. Unlike Face Link,
/// no Root/Hips are sent, so every model keeps its own rest height.
pub fn packets(f: &Frame, time: f32, full: bool) -> Vec<Vec<u8>> {
    let mut m = vec![msg("/VMC/Ext/OK", vec![OscType::Int(1)]), msg("/VMC/Ext/T", vec![OscType::Float(time)])];
    if f.arms && f.bones.is_empty() {
        for dir in [-1.0f32, 1.0] {
            let side = if dir > 0.0 { "LeftUpperArm" } else { "RightUpperArm" };
            let flip = if full || f.reverse_arms { 1.0 } else { -1.0 };
            m.push(bone(
                side,
                [if full { -1.0 } else { 1.0 } * dir * 0.084154, -0.0145, -0.00523],
                [0.0, 0.0, flip * dir * 0.63f32.sin(), 0.63f32.cos()],
            ));
        }
    }
    if !f.bones.iter().any(|(n, _)| n == "Head") {
        m.push(bone("Neck", [0.0, 0.114615, 0.033396], quat(f.angles, 0.21)));
        m.push(bone("Head", [0.0, 0.072209, -0.009307], quat(f.angles, 0.79)));
    }
    // VSeeFace takes arm rotations mirrored in X compared with Avatar Link (same rule as the fixed arm
    // pose above, including the «reverse arms» switch).
    let mirror = !full && !f.reverse_arms;
    for (name, q) in &f.bones {
        if !name.is_empty() && name.len() <= 64 && q.iter().all(|v| v.is_finite()) {
            let q = if mirror { [q[0], -q[1], -q[2], q[3]] } else { *q };
            m.push(bone(name, [0.0, 0.0, 0.0], q));
        }
    }
    for (name, v) in &f.blends {
        if !name.is_empty() && name.len() <= 64 {
            m.push(msg("/VMC/Ext/Blend/Val", vec![OscType::String(name.clone()), OscType::Float(v.clamp(0.0, 1.0))]));
        }
    }
    m.push(msg("/VMC/Ext/Blend/Apply", vec![]));

    let (mut out, mut cur, mut bytes) = (Vec::new(), Vec::new(), 16usize); // "#bundle\0" + timetag
    for x in m {
        let len = encoder::encode(&OscPacket::Message(x.clone())).map(|b| b.len()).unwrap_or(0);
        if bytes + 4 + len > MAX_DATAGRAM && !cur.is_empty() {
            out.push(bundle(std::mem::take(&mut cur)));
            bytes = 16;
        }
        bytes += 4 + len;
        cur.push(OscPacket::Message(x));
    }
    out.push(bundle(cur));
    out
}

static SOCKET: OnceLock<UdpSocket> = OnceLock::new();

/// targets: (port, full). Loopback only; a closed port just drops the datagrams.
#[tauri::command]
pub fn vmc_send(frame: Frame, time: f32, targets: Vec<(u16, bool)>) -> Result<(), String> {
    let sock = match SOCKET.get() {
        Some(s) => s,
        None => {
            let s = UdpSocket::bind("127.0.0.1:0").map_err(|e| format!("не удалось открыть UDP: {e}"))?;
            SOCKET.get_or_init(|| s)
        }
    };
    for (port, full) in targets {
        if port < 1024 {
            return Err(format!("недопустимый порт {port}"));
        }
        for p in packets(&frame, time, full) {
            let _ = sock.send_to(&p, ("127.0.0.1", port));
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use rosc::decoder::decode_udp;

    fn flatten(p: OscPacket, out: &mut Vec<OscMessage>) {
        match p {
            OscPacket::Message(m) => out.push(m),
            OscPacket::Bundle(b) => b.content.into_iter().for_each(|c| flatten(c, out)),
        }
    }

    #[test]
    fn splits_at_message_boundaries_and_applies_once() {
        let names = (0..70).map(|i| (format!("Shape{i:02}WithALongishName"), i as f32 / 70.0)).collect();
        let f = Frame { angles: [0.1, -0.4, 0.3], blends: names, arms: true, reverse_arms: false, bones: vec![] };
        for full in [true, false] {
            let pk = packets(&f, 0.03, full);
            assert!(pk.len() > 1, "70 shapes must not fit one datagram");
            let mut list = Vec::new();
            for p in &pk {
                assert!(p.len() <= MAX_DATAGRAM);
                let (rest, packet) = decode_udp(p).unwrap();
                assert!(rest.is_empty());
                flatten(packet, &mut list);
            }
            assert_eq!(list.last().unwrap().addr, "/VMC/Ext/Blend/Apply");
            assert_eq!(list.iter().filter(|m| m.addr == "/VMC/Ext/Blend/Apply").count(), 1);
            assert!(!list.iter().any(|m| m.args.first() == Some(&OscType::String("Hips".into()))), "no fixed hips");
            let shapes: std::collections::HashSet<_> = list.iter().filter(|m| m.addr == "/VMC/Ext/Blend/Val").map(|m| format!("{:?}", m.args[0])).collect();
            assert_eq!(shapes.len(), 70);
            for b in list.iter().filter(|m| m.addr == "/VMC/Ext/Bone/Pos") {
                assert_eq!(b.args.len(), 8);
                let q: Vec<f32> = b.args[4..].iter().map(|a| if let OscType::Float(v) = a { *v } else { panic!() }).collect();
                assert!((q.iter().map(|v| v * v).sum::<f32>().sqrt() - 1.0).abs() < 1e-5);
            }
        }
    }

    #[test]
    fn hand_bones_replace_the_fixed_arms_and_mirror_for_vseeface() {
        let q = [0.1f32, 0.2, 0.3, (1.0f32 - 0.14).sqrt()];
        let f = Frame { angles: [0.0; 3], blends: vec![], arms: true, reverse_arms: false, bones: vec![("LeftUpperArm".into(), q), ("LeftIndexDistal".into(), q)] };
        for (full, want) in [(true, q), (false, [q[0], -q[1], -q[2], q[3]])] {
            let mut list = Vec::new();
            for p in packets(&f, 0.0, full) {
                flatten(decode_udp(&p).unwrap().1, &mut list);
            }
            let bones: Vec<_> = list.iter().filter(|m| m.addr == "/VMC/Ext/Bone/Pos").collect();
            assert_eq!(bones.iter().filter(|m| m.args[0] == OscType::String("LeftUpperArm".into())).count(), 1, "no fixed arm next to the tracked one");
            let idx = bones.iter().find(|m| m.args[0] == OscType::String("LeftIndexDistal".into())).unwrap();
            let got: Vec<f32> = idx.args[4..].iter().map(|a| if let OscType::Float(v) = a { *v } else { panic!() }).collect();
            assert_eq!(got, want.to_vec());
        }
    }

    #[test]
    fn a_torso_brings_its_own_neck_and_head() {
        let q = [0.1f32, 0.2, 0.3, (1.0f32 - 0.14).sqrt()];
        let names = ["Spine", "Chest", "UpperChest", "Neck", "Head", "LeftUpperArm", "RightUpperArm"];
        let f = Frame { angles: [0.3; 3], blends: vec![], arms: true, reverse_arms: false, bones: names.map(|n| (n.to_string(), q)).to_vec() };
        let mut list = Vec::new();
        for p in packets(&f, 0.0, true) {
            flatten(decode_udp(&p).unwrap().1, &mut list);
        }
        let bones: Vec<_> = list.iter().filter(|m| m.addr == "/VMC/Ext/Bone/Pos").collect();
        assert_eq!(bones.iter().map(|m| m.args[0].clone()).collect::<Vec<_>>(), names.map(|n| OscType::String(n.into())));
        assert!(bones.iter().all(|m| m.args[4..] == q.map(OscType::Float)));
    }

    #[test]
    fn out_of_range_values_are_clamped() {
        let f = Frame { angles: [0.0; 3], blends: vec![("JawOpen".into(), 3.0), ("".into(), 1.0)], arms: false, reverse_arms: false, bones: vec![] };
        let mut list = Vec::new();
        for p in packets(&f, 0.0, true) {
            flatten(decode_udp(&p).unwrap().1, &mut list);
        }
        let vals: Vec<_> = list.iter().filter(|m| m.addr == "/VMC/Ext/Blend/Val").collect();
        assert_eq!(vals.len(), 1, "empty names are dropped");
        assert_eq!(vals[0].args[1], OscType::Float(1.0));
    }
}
