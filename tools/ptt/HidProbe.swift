// Lists USB/Bluetooth input devices and prints every raw input from non-built-in ones.
// Used to find which HID element a keyboard-mic button sends (it may bypass the keyboard path).
// Needs Input Monitoring permission for the app that runs it.
import Foundation
import IOKit.hid

setvbuf(stdout, nil, _IOLBF, 0)
let manager = IOHIDManagerCreate(kCFAllocatorDefault, IOOptionBits(kIOHIDOptionsTypeNone))
IOHIDManagerSetDeviceMatching(manager, nil)
func prop(_ d: IOHIDDevice, _ k: String) -> String { (IOHIDDeviceGetProperty(d, k as CFString)).map { "\($0)" } ?? "-" }
let open = IOHIDManagerOpen(manager, IOOptionBits(kIOHIDOptionsTypeNone))
if open != kIOReturnSuccess { print("cannot open HID devices (\(open)): allow this terminal in System Settings > Privacy & Security > Input Monitoring"); exit(3) }
if let devices = IOHIDManagerCopyDevices(manager) as? Set<IOHIDDevice> {
  for d in devices {
    print("device vendor=\(prop(d, kIOHIDVendorIDKey)) product=\(prop(d, kIOHIDProductIDKey)) name=\(prop(d, kIOHIDProductKey)) maker=\(prop(d, kIOHIDManufacturerKey)) transport=\(prop(d, kIOHIDTransportKey)) usage=\(prop(d, kIOHIDPrimaryUsagePageKey))/\(prop(d, kIOHIDPrimaryUsageKey))")
  }
}
IOHIDManagerRegisterInputValueCallback(manager, { _, _, _, value in
  let element = IOHIDValueGetElement(value), device = IOHIDElementGetDevice(element)
  let page = IOHIDElementGetUsagePage(element), usage = IOHIDElementGetUsage(element), v = IOHIDValueGetIntegerValue(value)
  let name = (IOHIDDeviceGetProperty(device, kIOHIDProductKey as CFString) as? String) ?? "?"
  // Skip the built-in keyboard/trackpad and pointer motion noise.
  if name.contains("Apple Internal") || page == 1 && (usage == 0x30 || usage == 0x31 || usage == 0x38) { return }
  let ms = Int(Date().timeIntervalSince1970 * 1000) % 100000
  print("t=\(ms) input device=\(name) page=\(page) usage=\(usage) value=\(v)")
}, nil)
// Full raw reports from non-Apple USB devices (the element value above only shows 8 bytes).
var reportBuffers: [UnsafeMutablePointer<UInt8>] = []
if CommandLine.arguments.contains("--raw"), let devices = IOHIDManagerCopyDevices(manager) as? Set<IOHIDDevice> {
  for d in devices where (IOHIDDeviceGetProperty(d, kIOHIDTransportKey as CFString) as? String) == "USB" && (IOHIDDeviceGetProperty(d, kIOHIDVendorIDKey as CFString) as? Int) != 1452 {
    let size = (IOHIDDeviceGetProperty(d, kIOHIDMaxInputReportSizeKey as CFString) as? Int) ?? 64
    let buf = UnsafeMutablePointer<UInt8>.allocate(capacity: max(size, 1)); reportBuffers.append(buf)
    IOHIDDeviceRegisterInputReportCallback(d, buf, max(size, 1), { _, _, sender, _, reportID, report, length in
      let ms = Int(Date().timeIntervalSince1970 * 1000) % 100000
      let hex = (0..<length).map { String(format: "%02x", report[$0]) }.joined(separator: " ")
      print("t=\(ms) raw id=\(reportID) len=\(length) \(hex)")
    }, nil)
  }
}
IOHIDManagerScheduleWithRunLoop(manager, CFRunLoopGetCurrent(), CFRunLoopMode.defaultMode.rawValue)
print("ready: press the keyboard-mic button a few times, then control+C")
CFRunLoopRun()
