// Re-activates an app by pid (NSRunningApplication). Test cleanup only: put the person's previous frontmost app back.
import AppKit
guard CommandLine.arguments.count > 1, let pid = Int32(CommandLine.arguments[1]), let app = NSRunningApplication(processIdentifier: pid) else { print("usage: freddai-activate <pid>"); exit(2) }
print(app.activate(options: []) ? "activated" : "failed")
