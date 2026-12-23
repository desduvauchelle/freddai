// Used when CallStandby.swift is not present: the real-matcher pass is skipped.
struct AdapterPartial { var t: Double; var text: String; var isFinal: Bool; var segs: [(String, Double, Double)] }
struct AdapterWakeEvent { var t: Double; var fromWakeStart: Double?; var cutFailure: String?; var repeatCue = false; var speechStarted: Bool; var captureEnd: Double?; var endReason: String; var commandText: String? = nil }
let standbyAdapterAvailable = false
func standbyAdapterRun(_ partials: [AdapterPartial], rms50ms: [Float], duration: Double) -> [AdapterWakeEvent] { [] }
struct AdapterWakeText { var phraseStart: Double?; var phraseEnd: Double?; var command: [String] }
func standbyCommandExtract(_ segs: [(String, Double, Double)], endSilence: Double = 0.8) -> [AdapterWakeText] { [] }
