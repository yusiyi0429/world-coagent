// Global key tap for Nexus push-to-talk on macOS.
//   keytap --learn          print the key code of every key pressed (find the keyboard-mic button)
//   keytap --key <code>     print "down" / "up" for that key and swallow it, so it never types into Feishu
//   keytap --key <code> --stop-key <code>   also print "stop" when the second key (the stop button) is pressed
//   keytap --key ... --spawn <program> <args...>   run the helper as a child and feed it these lines on its stdin.
//     Used by the login service: keytap is the process macOS asks Accessibility permission for, so only this
//     small binary needs it (not node as a whole). keytap exits when the helper does, and vice versa.
// Needs Accessibility permission for the app that runs it (System Settings > Privacy & Security).
import Foundation
import CoreGraphics
import AppKit

setvbuf(stdout, nil, _IOLBF, 0)
let all = CommandLine.arguments
let spawnAt = all.firstIndex(of: "--spawn")
// Flags after --spawn belong to the child, not to keytap.
let args = spawnAt.map { Array(all[..<$0]) } ?? all
let learn = args.contains("--learn")
func code(_ flag: String) -> Int64 {
  if let i = args.firstIndex(of: flag), i + 1 < args.count, let c = Int64(args[i + 1]) { return c }
  return -1
}
// --mods ctrl,alt,cmd,shift: the key counts only together with these modifiers (e.g. ⌃N from a button app).
func mods(_ flag: String) -> UInt64 {
  var required: UInt64 = 0
  if let i = args.firstIndex(of: flag), i + 1 < args.count {
    for m in args[i + 1].split(separator: ",") {
      switch m { case "ctrl": required |= CGEventFlags.maskControl.rawValue; case "alt": required |= CGEventFlags.maskAlternate.rawValue
      case "cmd": required |= CGEventFlags.maskCommand.rawValue; case "shift": required |= CGEventFlags.maskShift.rawValue; default: break }
    }
  }
  return required
}
// One watched key: the talk button reports "down"/"up", the stop button only "stop" on press.
final class Watched {
  let target: Int64, required: UInt64, stop: Bool
  var held = false
  init(_ target: Int64, _ required: UInt64, stop: Bool) { self.target = target; self.required = required; self.stop = stop }
  func press() { if !held { held = true; print(stop ? "stop" : "down") } }
  func release() { if held { held = false; if !stop { print("up") } } }
}
let talk = Watched(code("--key"), mods("--mods"), stop: false)
let stopKey = Watched(code("--stop-key"), mods("--stop-mods"), stop: true)
let watched = [talk, stopKey].filter { $0.target >= 0 }
let target = talk.target
func modNames(_ f: CGEventFlags) -> String {
  var n: [String] = []
  if f.contains(.maskControl) { n.append("ctrl") }; if f.contains(.maskAlternate) { n.append("alt") }
  if f.contains(.maskCommand) { n.append("cmd") }; if f.contains(.maskShift) { n.append("shift") }
  return n.joined(separator: ",")
}
if !learn && target < 0 { FileHandle.standardError.write("usage: keytap --learn | --key <code> [--mods ctrl] [--stop-key <code> --stop-mods ctrl]\n".data(using: .utf8)!); exit(2) }

// 14 = system-defined events: media keys, dictation/microphone keys, many keyboard-mic buttons.
// Their codes are reported as 1000 + the key's code so they never collide with normal keys.
let systemDefined: UInt32 = 14
let mask = (1 << CGEventType.keyDown.rawValue) | (1 << CGEventType.keyUp.rawValue) | (1 << CGEventType.flagsChanged.rawValue) | (1 << UInt64(systemDefined))
let callback: CGEventTapCallBack = { _, type, event, _ in
  if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput { return Unmanaged.passUnretained(event) }
  if type.rawValue == systemDefined {
    guard let ns = NSEvent(cgEvent: event), ns.subtype.rawValue == 8 else {
      if learn, let ns = NSEvent(cgEvent: event) { print("system \(ns.subtype.rawValue) \(ns.data1)") }
      return Unmanaged.passUnretained(event)
    }
    let data = ns.data1, sysCode = Int64(1000 + ((data & 0xFFFF0000) >> 16)), pressed = ((data & 0xFF00) >> 8) == 0xA
    let repeatSys = (data & 0x1) != 0
    if learn { if pressed && !repeatSys { print("key \(sysCode)") }; return Unmanaged.passUnretained(event) }
    guard let key = watched.first(where: { $0.target == sysCode }) else { return Unmanaged.passUnretained(event) }
    if pressed { key.press() } else { key.release() }
    return nil
  }
  let code = event.getIntegerValueField(.keyboardEventKeycode)
  let repeatKey = event.getIntegerValueField(.keyboardEventAutorepeat) != 0
  if learn {
    if type == .keyDown && !repeatKey { let m = modNames(event.flags); print(m.isEmpty ? "key \(code)" : "key \(code) \(m)") }
    if type == .flagsChanged { print("modifier \(code)") }
    return Unmanaged.passUnretained(event)
  }
  // With required modifiers, a plain N (normal typing) passes through untouched; a key-up is matched if its down was.
  let flags = event.flags.rawValue
  let match: (Watched) -> Bool = { k in
    guard k.target == code else { return false }
    if type == .keyDown { return k.required == 0 || (flags & k.required) == k.required }
    if type == .keyUp { return k.required == 0 || k.held }
    return true
  }
  guard let key = watched.first(where: { match($0) && ($0.held || type != .keyUp) }) ?? watched.first(where: match) else { return Unmanaged.passUnretained(event) }
  switch type {
  case .keyDown: key.press()
  case .keyUp: key.release()
  case .flagsChanged:
    // A modifier used as the button (e.g. right Option): pressed and released arrive as flag changes.
    if key.held { key.release() } else { key.press() }
  default: break
  }
  return nil
}
var child: Process? = nil
if let i = spawnAt, i + 1 < all.count {
  let p = Process(), pipe = Pipe()
  p.executableURL = URL(fileURLWithPath: all[i + 1]); p.arguments = Array(all[(i + 2)...])
  p.standardInput = pipe
  p.terminationHandler = { proc in exit(proc.terminationStatus == 0 ? 0 : 1) }
  do { try p.run() } catch { FileHandle.standardError.write("cannot start \(all[i + 1])\n".data(using: .utf8)!); exit(4) }
  // From here on every print() goes to the child's stdin instead of our stdout.
  fflush(stdout); dup2(pipe.fileHandleForWriting.fileDescriptor, STDOUT_FILENO)
  child = p
  signal(SIGPIPE, SIG_IGN)
  for sig in [SIGTERM, SIGINT] { signal(sig) { _ in exit(0) } }
}
guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .defaultTap,
                                  eventsOfInterest: CGEventMask(mask), callback: callback, userInfo: nil) else {
  FileHandle.standardError.write((spawnAt != nil ? "cannot read the keyboard: add \(all[0]) in System Settings > Privacy & Security > Accessibility\n" : "cannot read the keyboard: allow this terminal in System Settings > Privacy & Security > Accessibility\n").data(using: .utf8)!)
  exit(3)
}
let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
CFRunLoopAddSource(CFRunLoopGetCurrent(), source, .commonModes)
CGEvent.tapEnable(tap: tap, enable: true)
print(learn ? "ready: press keys, Ctrl-C to quit" : "ready")
CFRunLoopRun()
