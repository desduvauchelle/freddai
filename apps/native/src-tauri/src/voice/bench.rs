//! Offline STT accuracy + speed benchmark through the app's real `transcribe_file`.
//! Run: STT_MANIFEST=<manifest.json> STT_OUT=<raw.json> cargo test --release -p freddai-native --lib voice::bench -- --ignored --nocapture

use super::{
    download, registry, settings::SettingsPatch, status, transcribe, transcribe_file,
    update_settings,
};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    time::{Duration, Instant},
};

const ROOT: &str = "/tmp/freddai-stt-bench/root";
/// Model ids come from the registry, so the benchmark always covers what the app offers.
fn model_ids() -> Vec<&'static str> {
    registry::MODELS.iter().map(|m| m.id).collect()
}

fn ensure_model(root: &Path, id: &str) {
    let m = registry::find(id).expect("model in registry");
    if download::is_installed(root, m) {
        println!("model {id}: already installed");
        return;
    }
    let t = Instant::now();
    super::download_model(root, id).expect("start download");
    loop {
        let st = status(root);
        let ms = st.models.iter().find(|m| m.id == id).unwrap();
        if ms.installed {
            break;
        }
        if let Some(d) = &ms.download {
            if let Some(e) = &d.error {
                panic!("download {id} failed: {e}");
            }
        }
        assert!(
            t.elapsed() < Duration::from_secs(3600),
            "download timeout {id}"
        );
        std::thread::sleep(Duration::from_millis(500));
    }
    println!("model {id}: downloaded in {:?}", t.elapsed());
}

#[test]
#[ignore]
fn stt_benchmark() {
    let manifest_path = std::env::var("STT_MANIFEST").expect("STT_MANIFEST");
    let out_path = std::env::var("STT_OUT").expect("STT_OUT");
    let manifest: Vec<Value> =
        serde_json::from_str(&std::fs::read_to_string(&manifest_path).unwrap()).unwrap();
    let root = PathBuf::from(std::env::var("STT_ROOT").unwrap_or_else(|_| ROOT.into()));
    std::fs::create_dir_all(&root).unwrap();
    // STT_ONLY_MODEL: one registry id, or several separated by commas.
    let only_models: Option<Vec<String>> = std::env::var("STT_ONLY_MODEL").ok().map(|v| {
        v.split(',')
            .map(|x| x.trim().to_string())
            .filter(|x| !x.is_empty())
            .collect()
    });
    if let Some(o) = &only_models {
        for id in o {
            assert!(
                registry::find(id).is_some(),
                "STT_ONLY_MODEL={id} is not in the registry (have: {:?})",
                model_ids()
            );
        }
    }
    let models: Vec<&str> = model_ids()
        .into_iter()
        .filter(|id| {
            only_models
                .as_ref()
                .map_or(true, |o| o.iter().any(|x| x == id))
        })
        .collect();
    for id in &models {
        ensure_model(&root, id);
    }

    let profile = if cfg!(debug_assertions) {
        "debug"
    } else {
        "release"
    };
    let mut configs: Vec<Value> = vec![];
    for model in models {
        transcribe::unload_all();
        update_settings(
            &root,
            SettingsPatch {
                active_model: Some(model.into()),
                enabled: Some(true),
                language: Some("auto".into()),
                remove_filler_words: Some(true),
                ..Default::default()
            },
        )
        .unwrap();
        // Cold call: engine unloaded, so this wall time = model load + one transcription (load cannot be timed separately; load_into is private).
        let first = PathBuf::from(manifest[0]["wav"].as_str().unwrap());
        let t = Instant::now();
        let cold = transcribe_file(&root, &first);
        let cold_ms = t.elapsed().as_millis() as u64;
        println!(
            "[{model}] cold first call (load + 1 transcription): {cold_ms} ms ok={}",
            cold.is_ok()
        );
        // Parakeet has no language parameter, so a second language setting would repeat the same run.
        let langs: &[&str] = if registry::find(model).unwrap().applies_language() {
            &["auto", "en"]
        } else {
            &["auto"]
        };
        for lang in langs.iter().copied() {
            update_settings(
                &root,
                SettingsPatch {
                    language: Some(lang.into()),
                    ..Default::default()
                },
            )
            .unwrap();
            for (input, key) in [("wav", "wav"), ("m4a-32k", "m4a")] {
                let wp = PathBuf::from(manifest[0][key].as_str().unwrap());
                let t = Instant::now();
                let _ = transcribe_file(&root, &wp); // untimed warm-up for this configuration
                let warm_ms = t.elapsed().as_millis() as u64;
                let mut clips = vec![];
                for c in &manifest {
                    let p = PathBuf::from(c[key].as_str().unwrap());
                    let t = Instant::now();
                    let r = transcribe_file(&root, &p);
                    let ms = t.elapsed().as_secs_f64() * 1000.0;
                    let (text, error, tmodel) = match r {
                        Ok(tr) => (tr.text, Value::Null, tr.model),
                        Err(e) => (String::new(), json!(e), String::new()),
                    };
                    clips.push(json!({"id": c["id"], "text": text, "ms": ms, "audio_s": c["duration"], "error": error, "model_used": tmodel}));
                }
                println!("[{model}] {input} lang={lang} done ({} clips)", clips.len());
                configs.push(json!({"model": model, "input": input, "language": lang, "cold_first_call_ms": cold_ms, "warmup_ms": warm_ms, "profile": profile, "clips": clips}));
                std::fs::write(
                    &out_path,
                    serde_json::to_string_pretty(&json!({"profile": profile, "configs": configs}))
                        .unwrap(),
                )
                .unwrap();
            }
        }
    }
    transcribe::unload_all(); // ggml-metal asserts in static destructors otherwise
}
