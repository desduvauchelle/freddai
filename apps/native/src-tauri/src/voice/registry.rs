//! Static registry of downloadable speech models (pinned HF revisions).
//!
//! Two engine kinds: Whisper (one ggml file, whisper.cpp) and Parakeet (a folder of four ONNX/text
//! files, ONNX Runtime via transcribe-rs). A model is a list of files; it counts as installed only
//! when every file is present with its exact size (see `download::is_installed`).

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EngineKind {
    Whisper,
    Parakeet,
}

impl EngineKind {
    pub fn as_str(self) -> &'static str {
        match self {
            EngineKind::Whisper => "whisper",
            EngineKind::Parakeet => "parakeet",
        }
    }
}

pub struct ModelFile {
    /// File name inside the model folder.
    pub name: &'static str,
    pub url: &'static str,
    pub sha256: &'static str,
    pub size_bytes: u64,
}

pub struct ModelDef {
    pub id: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    pub language_label: &'static str,
    pub engine: EngineKind,
    pub files: &'static [ModelFile],
    pub recommended: bool,
    /// Dictation accuracy, 1 (basic) to 5 (best). Shown in Settings so models compare at a glance.
    pub quality: u8,
    /// Transcription speed, 1 (slowest) to 5 (fastest).
    pub speed: u8,
}

impl ModelDef {
    pub fn size_bytes(&self) -> u64 {
        self.files.iter().map(|f| f.size_bytes).sum()
    }
    /// Whisper takes a language hint; Parakeet has no language parameter (v3 detects it, v2 is English only).
    pub fn applies_language(&self) -> bool {
        self.engine == EngineKind::Whisper
    }
}

#[cfg(test)]
pub(crate) const WHISPER_REV: &str = "5359861c739e955e79d9a303bcbc70fb988958b1";
#[cfg(test)]
pub(crate) const PARAKEET_V3_REV: &str = "8f23f0c03c8761650bdb5b40aaf3e40d2c15f1ce";
#[cfg(test)]
pub(crate) const PARAKEET_V2_REV: &str = "0bbb45a3365852604aef28b538a8f066f4ccaa85";

pub static MODELS: &[ModelDef] = &[
    ModelDef {
        id: "parakeet-v3",
        name: "Parakeet v3",
        description: "Most accurate and fastest in our tests. Detects the language itself; covers 25 European languages but not Japanese or Chinese (use Whisper Turbo for those)",
        language_label: "25 European languages",
        engine: EngineKind::Parakeet,
        files: &[
            ModelFile {
                name: "encoder-model.int8.onnx",
                url: "https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx/resolve/8f23f0c03c8761650bdb5b40aaf3e40d2c15f1ce/encoder-model.int8.onnx",
                sha256: "6139d2fa7e1b086097b277c7149725edbab89cc7c7ae64b23c741be4055aff09",
                size_bytes: 652_183_999,
            },
            ModelFile {
                name: "decoder_joint-model.int8.onnx",
                url: "https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx/resolve/8f23f0c03c8761650bdb5b40aaf3e40d2c15f1ce/decoder_joint-model.int8.onnx",
                sha256: "eea7483ee3d1a30375daedc8ed83e3960c91b098812127a0d99d1c8977667a70",
                size_bytes: 18_202_004,
            },
            ModelFile {
                name: "nemo128.onnx",
                url: "https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx/resolve/8f23f0c03c8761650bdb5b40aaf3e40d2c15f1ce/nemo128.onnx",
                sha256: "a9fde1486ebfcc08f328d75ad4610c67835fea58c73ba57e3209a6f6cf019e9f",
                size_bytes: 139_764,
            },
            ModelFile {
                name: "vocab.txt",
                url: "https://huggingface.co/istupakov/parakeet-tdt-0.6b-v3-onnx/resolve/8f23f0c03c8761650bdb5b40aaf3e40d2c15f1ce/vocab.txt",
                sha256: "d58544679ea4bc6ac563d1f545eb7d474bd6cfa467f0a6e2c1dc1c7d37e3c35d",
                size_bytes: 93_939,
            },
        ],
        recommended: true,
        quality: 5,
        speed: 5,
    },
    ModelDef {
        id: "parakeet-v2",
        name: "Parakeet v2 (English only)",
        description: "English only. About as accurate as Whisper Turbo on English and much faster; the language setting does not apply",
        language_label: "English only",
        engine: EngineKind::Parakeet,
        files: &[
            ModelFile {
                name: "encoder-model.int8.onnx",
                url: "https://huggingface.co/istupakov/parakeet-tdt-0.6b-v2-onnx/resolve/0bbb45a3365852604aef28b538a8f066f4ccaa85/encoder-model.int8.onnx",
                sha256: "3e0581fda6ab843888b51e56d7ee78b6d5bc3237ec113af1f732d1d5286aa155",
                size_bytes: 652_184_014,
            },
            ModelFile {
                name: "decoder_joint-model.int8.onnx",
                url: "https://huggingface.co/istupakov/parakeet-tdt-0.6b-v2-onnx/resolve/0bbb45a3365852604aef28b538a8f066f4ccaa85/decoder_joint-model.int8.onnx",
                sha256: "a449f49acd68979d418651dd2dcb737cc0f1bf0225e009e29ee326354edbf7d3",
                size_bytes: 8_998_286,
            },
            ModelFile {
                name: "nemo128.onnx",
                url: "https://huggingface.co/istupakov/parakeet-tdt-0.6b-v2-onnx/resolve/0bbb45a3365852604aef28b538a8f066f4ccaa85/nemo128.onnx",
                sha256: "a9fde1486ebfcc08f328d75ad4610c67835fea58c73ba57e3209a6f6cf019e9f",
                size_bytes: 139_764,
            },
            ModelFile {
                name: "vocab.txt",
                url: "https://huggingface.co/istupakov/parakeet-tdt-0.6b-v2-onnx/resolve/0bbb45a3365852604aef28b538a8f066f4ccaa85/vocab.txt",
                sha256: "ec182b70dd42113aff6c5372c75cac58c952443eb22322f57bbd7f53977d497d",
                size_bytes: 9_384,
            },
        ],
        recommended: false,
        quality: 4,
        speed: 5,
    },
    ModelDef {
        id: "whisper-turbo-q5",
        name: "Whisper Turbo Q5",
        description: "Accurate in every language Whisper knows, including Japanese and Chinese, but several times slower than Parakeet",
        language_label: "Multilingual",
        engine: EngineKind::Whisper,
        files: &[ModelFile {
            name: "ggml-large-v3-turbo-q5_0.bin",
            url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo-q5_0.bin",
            sha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
            size_bytes: 574_041_195,
        }],
        recommended: false,
        quality: 4,
        speed: 3,
    },
    ModelDef {
        id: "whisper-turbo-q8",
        name: "Whisper Turbo Q8",
        description: "Same model as Q5 at higher precision: larger download and memory use, no measured accuracy gain, slowest option",
        language_label: "Multilingual",
        engine: EngineKind::Whisper,
        files: &[ModelFile {
            name: "ggml-large-v3-turbo-q8_0.bin",
            url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-large-v3-turbo-q8_0.bin",
            sha256: "317eb69c11673c9de1e1f0d459b253999804ec71ac4c23c17ecf5fbe24e259a1",
            size_bytes: 874_188_075,
        }],
        recommended: false,
        quality: 4,
        speed: 2,
    },
];

pub fn find(id: &str) -> Option<&'static ModelDef> {
    MODELS.iter().find(|m| m.id == id)
}

#[cfg(test)]
pub fn recommended() -> &'static ModelDef {
    MODELS
        .iter()
        .find(|m| m.recommended)
        .expect("registry has a recommended model")
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    fn pinned_rev(m: &ModelDef) -> &'static str {
        match m.id {
            "parakeet-v3" => PARAKEET_V3_REV,
            "parakeet-v2" => PARAKEET_V2_REV,
            _ => WHISPER_REV,
        }
    }

    #[test]
    fn ids_unique_one_recommended_urls_pinned() {
        let ids: HashSet<_> = MODELS.iter().map(|m| m.id).collect();
        assert_eq!(ids.len(), MODELS.len());
        assert_eq!(MODELS.iter().filter(|m| m.recommended).count(), 1);
        for m in MODELS {
            assert!(!m.files.is_empty(), "{} has no files", m.id);
            let names: HashSet<_> = m.files.iter().map(|f| f.name).collect();
            assert_eq!(
                names.len(),
                m.files.len(),
                "{} has duplicate file names",
                m.id
            );
            for f in m.files {
                assert!(
                    f.url.contains(pinned_rev(m)),
                    "{}/{} not pinned",
                    m.id,
                    f.name
                );
                assert!(
                    f.url.ends_with(f.name),
                    "{}/{} url does not end with the file name",
                    m.id,
                    f.name
                );
                assert_eq!(f.sha256.len(), 64, "{}/{} sha256", m.id, f.name);
                assert!(f.size_bytes > 0);
            }
            assert!(m.size_bytes() > 0);
            assert!(
                (1..=5).contains(&m.quality),
                "{} quality out of 1..=5",
                m.id
            );
            assert!((1..=5).contains(&m.speed), "{} speed out of 1..=5", m.id);
        }
    }

    #[test]
    fn parakeet_v3_is_recommended_and_retired_models_are_gone() {
        assert_eq!(recommended().id, "parakeet-v3");
        assert!(!find("whisper-turbo-q5").unwrap().recommended);
        assert!(
            find("whisper-base").is_none()
                && find("whisper-small").is_none()
                && find("nope").is_none()
        );
        for id in [
            "parakeet-v3",
            "parakeet-v2",
            "whisper-turbo-q5",
            "whisper-turbo-q8",
        ] {
            assert!(find(id).is_some(), "{id} missing");
        }
        assert_eq!(MODELS.len(), 4);
    }

    #[test]
    fn engine_kinds_and_language_support() {
        for id in ["parakeet-v3", "parakeet-v2"] {
            let m = find(id).unwrap();
            assert_eq!(m.engine, EngineKind::Parakeet);
            assert!(!m.applies_language());
            let names: Vec<_> = m.files.iter().map(|f| f.name).collect();
            for needed in [
                "encoder-model.int8.onnx",
                "decoder_joint-model.int8.onnx",
                "nemo128.onnx",
                "vocab.txt",
            ] {
                assert!(names.contains(&needed), "{id} missing {needed}");
            }
        }
        assert_eq!(find("parakeet-v2").unwrap().language_label, "English only");
        assert!(find("parakeet-v2").unwrap().name.contains("English only"));
        for id in ["whisper-turbo-q5", "whisper-turbo-q8"] {
            let m = find(id).unwrap();
            assert_eq!(m.engine, EngineKind::Whisper);
            assert!(m.applies_language());
            assert_eq!(m.files.len(), 1);
        }
    }
}
