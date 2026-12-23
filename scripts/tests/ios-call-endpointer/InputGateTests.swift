import Foundation

func runInputGateTests() -> Int {
  let gate = CallInputGate()
  let queued = gate.inputEpoch()
  precondition(queued != nil)
  gate.setBlocked(true)
  precondition(gate.inputEpoch() == nil)
  gate.setBlocked(false)
  precondition(gate.inputEpoch() != queued, "an old writer callback crossed mute/unmute")
  var request = CallTap(id: 2, target: false)
  precondition(request.accepts(2, target: false))
  precondition(!request.accepts(2, target: true))
  request.failed = true
  precondition(!request.accepts(2, target: false), "late resume after timeout")
  request = CallTap(id: 3, target: true)
  precondition(!request.accepts(2, target: false), "old unmute after a new mute")
  request.confirmed = true
  precondition(!request.accepts(3, target: true), "duplicate acknowledgement")
  print("PASS input gate epochs and tap ordering")
  return 0
}
