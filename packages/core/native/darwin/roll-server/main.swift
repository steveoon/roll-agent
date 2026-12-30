import AppKit
import ApplicationServices
import CoreGraphics
import CoreServices
import Darwin
import Foundation
import ScreenCaptureKit
import Security

struct PermissionSnapshot: Codable {
  let platform: String
  let osMajorVersion: Int
  let bundleId: String
  let displayName: String
  let appPath: String?
  let executablePath: String
  let pid: Int32
  let signingMode: String
  let accessibility: String
  let accessibilityDetail: String?
  let screenRecording: String
  let screenLocked: Bool
  let checkedAt: String
}

struct ControlRequest: Codable {
  let action: String
  let permission: String?
  let openSettings: Bool?
}

struct ControlResponse: Codable {
  let ok: Bool
  let pid: Int32?
  let bundleId: String?
  let requested: String?
  let permissions: PermissionSnapshot?
  let error: String?
}

private func isoNow() -> String {
  let formatter = ISO8601DateFormatter()
  formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
  return formatter.string(from: Date())
}

private func detectSigningMode() -> String {
  var selfCode: SecCode?
  guard SecCodeCopySelf([], &selfCode) == errSecSuccess, let code = selfCode else {
    return "unsigned"
  }
  var staticCode: SecStaticCode?
  guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let sCode = staticCode else {
    return "unsigned"
  }
  var infoDict: CFDictionary?
  let status = SecCodeCopySigningInformation(
    sCode,
    SecCSFlags(rawValue: kSecCSSigningInformation),
    &infoDict
  )
  guard status == errSecSuccess, let info = infoDict as? [String: Any] else {
    return "unsigned"
  }
  if let teamId = info[kSecCodeInfoTeamIdentifier as String] as? String, !teamId.isEmpty {
    return "signed"
  }
  if let flags = info[kSecCodeInfoFlags as String] as? UInt32 {
    let adhocFlag = SecCodeSignatureFlags.adhoc.rawValue
    if (flags & adhocFlag) != 0 {
      return "adhoc"
    }
  }
  return info[kSecCodeInfoIdentifier as String] != nil ? "adhoc" : "unsigned"
}

private func isScreenLocked() -> Bool {
  guard let dict = CGSessionCopyCurrentDictionary() as? [String: Any] else {
    return false
  }
  if let locked = dict["CGSSessionScreenIsLocked"] as? Bool {
    return locked
  }
  if let lockedNum = dict["CGSSessionScreenIsLocked"] as? NSNumber {
    return lockedNum.boolValue
  }
  return false
}

/// Cross-check Accessibility trust to distinguish full access from macOS per-target overrides.
private func probeAccessibility(screenLocked: Bool) -> (state: String, detail: String?) {
  let trusted = AXIsProcessTrusted()
  if !trusted {
    return ("denied", "未授予辅助功能权限")
  }

  if screenLocked {
    return ("full", "已授权（当前锁屏，跳过前台窗口交叉探活）")
  }

  // On macOS 27+, AXIsProcessTrusted() may return true even when only per-target access is granted.
  // Probe system-wide focused app and always-present system UI hosts (Dock / Finder) read-only.
  let systemWide = AXUIElementCreateSystemWide()
  var focusedRef: CFTypeRef?
  let focusedStatus = AXUIElementCopyAttributeValue(
    systemWide,
    kAXFocusedApplicationAttribute as CFString,
    &focusedRef
  )
  if focusedStatus == .apiDisabled {
    return (
      "partial",
      "检测到辅助功能受限于部分 App（AXFocusedApplication 返回 -25211）；请在系统设置中允许 Roll Server 控制整台 Mac 和所有 App"
    )
  }

  let probeBundleIds = ["com.apple.dock", "com.apple.finder"]
  let selfPid = getpid()
  var probePids: [(pid: pid_t, label: String)] = []
  if let front = NSWorkspace.shared.frontmostApplication, front.processIdentifier != selfPid {
    probePids.append((front.processIdentifier, front.bundleIdentifier ?? "frontmost"))
  }
  for bundleId in probeBundleIds {
    for app in NSRunningApplication.runningApplications(withBundleIdentifier: bundleId) {
      if app.processIdentifier != selfPid && !probePids.contains(where: { $0.pid == app.processIdentifier }) {
        probePids.append((app.processIdentifier, bundleId))
      }
    }
  }

  var apiDisabledTargets: [String] = []
  var succeededCount = 0
  for target in probePids {
    let elem = AXUIElementCreateApplication(target.pid)
    var roleRef: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(elem, kAXRoleAttribute as CFString, &roleRef)
    if err == .apiDisabled {
      apiDisabledTargets.append(target.label)
    } else if err == .success {
      succeededCount += 1
    }
  }

  if !apiDisabledTargets.isEmpty {
    let sample = apiDisabledTargets.prefix(2).joined(separator: ", ")
    return (
      "partial",
      "仅授权了部分 App（访问 \(sample) 返回 -25211）；请在系统设置中允许 Roll Server 完整辅助功能权限"
    )
  }

  if succeededCount == 0 && focusedStatus != .success && focusedStatus != .noValue {
    return ("full", "AXIsProcessTrusted=true（交叉探活状态码 \(focusedStatus.rawValue)）")
  }
  return ("full", nil)
}

private func probePermissions() -> PermissionSnapshot {
  let bundle = Bundle.main
  let bundleId = bundle.bundleIdentifier ?? "com.roll-agent.server"
  let displayName =
    (bundle.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)
    ?? (bundle.object(forInfoDictionaryKey: "CFBundleName") as? String)
    ?? "Roll Server"
  let executablePath = bundle.executablePath ?? CommandLine.arguments[0]
  let appPath = bundle.bundlePath.hasSuffix(".app") ? bundle.bundlePath : nil
  let locked = isScreenLocked()
  let ax = probeAccessibility(screenLocked: locked)
  let screenRecording = CGPreflightScreenCaptureAccess() ? "granted" : "denied"

  return PermissionSnapshot(
    platform: "darwin",
    osMajorVersion: ProcessInfo.processInfo.operatingSystemVersion.majorVersion,
    bundleId: bundleId,
    displayName: displayName,
    appPath: appPath,
    executablePath: executablePath,
    pid: getpid(),
    signingMode: detectSigningMode(),
    accessibility: ax.state,
    accessibilityDetail: ax.detail,
    screenRecording: screenRecording,
    screenLocked: locked,
    checkedAt: isoNow()
  )
}

private func registerBundleWithLaunchServices() {
  let bundleUrl = Bundle.main.bundleURL as CFURL
  _ = LSRegisterURL(bundleUrl, true)
}

private func ensureAccessoryAppConnectedOnMain() {
  if Thread.isMainThread {
    let app = NSApplication.shared
    _ = app.setActivationPolicy(.accessory)
    return
  }
  DispatchQueue.main.sync {
    let app = NSApplication.shared
    _ = app.setActivationPolicy(.accessory)
  }
}

private func openSystemSettingsPane(urlString: String) {
  guard let url = URL(string: urlString) else { return }
  let openBlock = {
    NSWorkspace.shared.open(url)
  }
  if Thread.isMainThread {
    openBlock()
  } else {
    DispatchQueue.main.sync(execute: openBlock)
  }
}

/// Triggers ScreenCaptureKit shareable-content enumeration briefly so macOS 14-26 tccd
/// reliably registers this bundle in the "Screen & System Audio Recording" list even when
/// CGRequestScreenCaptureAccess() alone is silent for background LaunchAgent apps.
private func triggerScreenCaptureTccRegistration(waitSeconds: TimeInterval = 0.6) {
  let semaphore = DispatchSemaphore(value: 0)
  SCShareableContent.getExcludingDesktopWindows(true, onScreenWindowsOnly: true) { _, _ in
    semaphore.signal()
  }
  if Thread.isMainThread {
    let deadline = Date().addingTimeInterval(waitSeconds)
    while semaphore.wait(timeout: .now()) != .success && Date() < deadline {
      _ = RunLoop.main.run(mode: .default, before: Date().addingTimeInterval(0.05))
    }
  } else {
    _ = semaphore.wait(timeout: .now() + waitSeconds)
  }
}

private func requestPermission(_ permission: String, openSettings: Bool) -> Bool {
  switch permission {
  case "accessibility":
    registerBundleWithLaunchServices()
    ensureAccessoryAppConnectedOnMain()
    let promptBlock = {
      let key = kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String
      let options = [key: true] as CFDictionary
      _ = AXIsProcessTrustedWithOptions(options)
    }
    if Thread.isMainThread {
      promptBlock()
    } else {
      DispatchQueue.main.sync(execute: promptBlock)
    }
    if openSettings {
      openSystemSettingsPane(
        urlString: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
      )
    }
    return true
  case "screen-recording":
    registerBundleWithLaunchServices()
    ensureAccessoryAppConnectedOnMain()
    let requestCg = {
      _ = CGRequestScreenCaptureAccess()
    }
    if Thread.isMainThread {
      requestCg()
    } else {
      DispatchQueue.main.sync(execute: requestCg)
    }
    triggerScreenCaptureTccRegistration(waitSeconds: 0.6)
    if openSettings {
      openSystemSettingsPane(
        urlString: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
      )
    }
    return true
  default:
    return false
  }
}

private func encodeJsonLine<T: Encodable>(_ value: T) -> Data {
  let encoder = JSONEncoder()
  encoder.outputFormatting = [.sortedKeys, .withoutEscapingSlashes]
  var data = (try? encoder.encode(value)) ?? Data("{\"ok\":false,\"error\":\"encode_failed\"}".utf8)
  data.append(0x0A)
  return data
}

private func writeAll(fd: Int32, data: Data) {
  data.withUnsafeBytes { rawBuf in
    guard let base = rawBuf.baseAddress else { return }
    var sent = 0
    while sent < rawBuf.count {
      let n = Darwin.write(fd, base.advanced(by: sent), rawBuf.count - sent)
      if n <= 0 {
        if errno == EINTR { continue }
        break
      }
      sent += n
    }
  }
}

private func handleControlClient(clientFd: Int32) {
  defer { Darwin.close(clientFd) }

  var noSigPipe: Int32 = 1
  _ = setsockopt(
    clientFd,
    SOL_SOCKET,
    SO_NOSIGPIPE,
    &noSigPipe,
    socklen_t(MemoryLayout<Int32>.size)
  )

  var timeout = timeval(tv_sec: 3, tv_usec: 0)
  _ = setsockopt(
    clientFd,
    SOL_SOCKET,
    SO_RCVTIMEO,
    &timeout,
    socklen_t(MemoryLayout<timeval>.size)
  )
  _ = setsockopt(
    clientFd,
    SOL_SOCKET,
    SO_SNDTIMEO,
    &timeout,
    socklen_t(MemoryLayout<timeval>.size)
  )

  var peerUid: uid_t = 0
  var peerGid: gid_t = 0
  if getpeereid(clientFd, &peerUid, &peerGid) != 0 || peerUid != geteuid() {
    let denied = ControlResponse(
      ok: false,
      pid: nil,
      bundleId: nil,
      requested: nil,
      permissions: nil,
      error: "peer_unauthorized"
    )
    writeAll(fd: clientFd, data: encodeJsonLine(denied))
    return
  }

  var buffer = Data()
  var chunk = [UInt8](repeating: 0, count: 1024)
  while buffer.count < 4096 {
    let n = Darwin.read(clientFd, &chunk, chunk.count)
    if n < 0 {
      if errno == EINTR { continue }
      break
    }
    if n == 0 { break }
    buffer.append(contentsOf: chunk[0..<n])
    if buffer.contains(0x0A) { break }
  }

  guard let req = try? JSONDecoder().decode(ControlRequest.self, from: buffer) else {
    let badReq = ControlResponse(
      ok: false,
      pid: nil,
      bundleId: nil,
      requested: nil,
      permissions: nil,
      error: "invalid_request"
    )
    writeAll(fd: clientFd, data: encodeJsonLine(badReq))
    return
  }

  let response: ControlResponse
  switch req.action {
  case "ping":
    response = ControlResponse(
      ok: true,
      pid: getpid(),
      bundleId: Bundle.main.bundleIdentifier ?? "com.roll-agent.server",
      requested: nil,
      permissions: nil,
      error: nil
    )
  case "probe":
    let snapshot: PermissionSnapshot = DispatchQueue.main.sync {
      probePermissions()
    }
    response = ControlResponse(
      ok: true,
      pid: getpid(),
      bundleId: Bundle.main.bundleIdentifier ?? "com.roll-agent.server",
      requested: nil,
      permissions: snapshot,
      error: nil
    )
  case "request":
    let target = req.permission ?? ""
    let openSettings = req.openSettings ?? false
    if requestPermission(target, openSettings: openSettings) {
      let snapshot: PermissionSnapshot = DispatchQueue.main.sync {
        probePermissions()
      }
      response = ControlResponse(
        ok: true,
        pid: getpid(),
        bundleId: Bundle.main.bundleIdentifier ?? "com.roll-agent.server",
        requested: target,
        permissions: snapshot,
        error: nil
      )
    } else {
      response = ControlResponse(
        ok: false,
        pid: nil,
        bundleId: nil,
        requested: nil,
        permissions: nil,
        error: "unsupported_permission"
      )
    }
  default:
    response = ControlResponse(
      ok: false,
      pid: nil,
      bundleId: nil,
      requested: nil,
      permissions: nil,
      error: "unsupported_action"
    )
  }

  writeAll(fd: clientFd, data: encodeJsonLine(response))
}

private final class ControlSocketServer {
  private let socketPath: String
  private var listenFd: Int32 = -1
  private let queue = DispatchQueue(label: "com.roll-agent.server.control", qos: .utility)
  private var stopped = false

  init(path: String) {
    self.socketPath = path
  }

  func start() -> Bool {
    let dir = (socketPath as NSString).deletingLastPathComponent
    try? FileManager.default.createDirectory(
      atPath: dir,
      withIntermediateDirectories: true,
      attributes: [.posixPermissions: 0o700]
    )
    Darwin.unlink(socketPath)

    let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return false }

    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let pathBytes = Array(socketPath.utf8)
    let maxLen = MemoryLayout.size(ofValue: addr.sun_path) - 1
    guard pathBytes.count <= maxLen else {
      Darwin.close(fd)
      return false
    }
    withUnsafeMutableBytes(of: &addr.sun_path) { raw in
      raw.initializeMemory(as: UInt8.self, repeating: 0)
      for (idx, byte) in pathBytes.enumerated() {
        raw[idx] = byte
      }
    }

    let addrLen = socklen_t(MemoryLayout<sockaddr_un>.size)
    let bindRes = withUnsafePointer(to: &addr) { ptr in
      ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
        Darwin.bind(fd, sockPtr, addrLen)
      }
    }
    guard bindRes == 0 else {
      Darwin.close(fd)
      return false
    }
    _ = Darwin.chmod(socketPath, 0o600)
    guard Darwin.listen(fd, 16) == 0 else {
      Darwin.close(fd)
      Darwin.unlink(socketPath)
      return false
    }

    self.listenFd = fd
    queue.async { [weak self] in
      self?.acceptLoop()
    }
    return true
  }

  private func acceptLoop() {
    while !stopped && listenFd >= 0 {
      var clientAddr = sockaddr_un()
      var clientLen = socklen_t(MemoryLayout<sockaddr_un>.size)
      let clientFd = withUnsafeMutablePointer(to: &clientAddr) { ptr in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
          Darwin.accept(listenFd, sockPtr, &clientLen)
        }
      }
      if clientFd < 0 {
        if errno == EINTR { continue }
        break
      }
      DispatchQueue.global(qos: .userInitiated).async {
        handleControlClient(clientFd: clientFd)
      }
    }
  }

  func stop() {
    stopped = true
    if listenFd >= 0 {
      let fd = listenFd
      listenFd = -1
      Darwin.shutdown(fd, SHUT_RDWR)
      Darwin.close(fd)
    }
    Darwin.unlink(socketPath)
  }
}

private func runSupervise(controlSocket: String?, childArgs: [String]) -> Int32 {
  guard let executable = childArgs.first, !executable.isEmpty else {
    fputs("RollServer: missing child command after --\n", stderr)
    return 2
  }

  registerBundleWithLaunchServices()

  let server: ControlSocketServer? = controlSocket.map { ControlSocketServer(path: $0) }
  if let server = server {
    if !server.start() {
      fputs("RollServer: warning: failed to start control socket at \(controlSocket ?? "")\n", stderr)
    }
  }
  defer {
    server?.stop()
  }

  var envMap = ProcessInfo.processInfo.environment
  envMap["ROLL_SERVER_SUPERVISED"] = "1"
  envMap["ROLL_SERVER_BUNDLE_ID"] = Bundle.main.bundleIdentifier ?? "com.roll-agent.server"
  if let socket = controlSocket {
    envMap["ROLL_SERVER_CONTROL_SOCKET"] = socket
  }

  let cArgs: [UnsafeMutablePointer<CChar>?] = childArgs.map { strdup($0) } + [nil]
  let cEnv: [UnsafeMutablePointer<CChar>?] = envMap.map { strdup("\($0.key)=\($0.value)") } + [nil]
  defer {
    for ptr in cArgs { if let ptr = ptr { free(ptr) } }
    for ptr in cEnv { if let ptr = ptr { free(ptr) } }
  }

  var childPid: pid_t = 0
  let spawnErr = posix_spawn(&childPid, executable, nil, nil, cArgs, cEnv)
  guard spawnErr == 0 else {
    let msg = String(cString: strerror(spawnErr))
    fputs("RollServer: posix_spawn failed for \(executable): \(msg)\n", stderr)
    return 127
  }

  let signalQueue = DispatchQueue(label: "com.roll-agent.server.signals")
  var signalSources: [DispatchSourceSignal] = []
  for sig in [SIGTERM, SIGINT, SIGHUP] {
    Darwin.signal(sig, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: sig, queue: signalQueue)
    source.setEventHandler {
      if childPid > 0 {
        _ = Darwin.kill(childPid, sig)
      }
    }
    source.resume()
    signalSources.append(source)
  }
  defer {
    for source in signalSources {
      source.cancel()
    }
  }

  final class ChildExitState: @unchecked Sendable {
    private let lock = NSLock()
    private var finished = false
    private var code: Int32 = 1

    func markExited(_ exitCode: Int32) {
      lock.lock()
      finished = true
      code = exitCode
      lock.unlock()
    }

    func snapshot() -> (finished: Bool, code: Int32) {
      lock.lock()
      let result = (finished, code)
      lock.unlock()
      return result
    }
  }

  let exitState = ChildExitState()
  let mainRunLoop = CFRunLoopGetMain()
  let waiterQueue = DispatchQueue(label: "com.roll-agent.server.waiter", qos: .utility)
  waiterQueue.async {
    var status: Int32 = 0
    var computedExitCode: Int32 = 1
    while true {
      let waited = Darwin.waitpid(childPid, &status, 0)
      if waited < 0 {
        if errno == EINTR { continue }
        computedExitCode = 1
        break
      }
      let termSignal = status & 0x7F
      computedExitCode = termSignal == 0 ? ((status >> 8) & 0xFF) : (128 + termSignal)
      break
    }
    exitState.markExited(computedExitCode)
    if let rl = mainRunLoop {
      CFRunLoopStop(rl)
      CFRunLoopWakeUp(rl)
    }
  }

  // Keep the main RunLoop pumping so macOS distributed TCC/Accessibility notifications
  // and DispatchQueue.main control requests are delivered promptly while supervising childPid.
  while !exitState.snapshot().finished {
    _ = CFRunLoopRunInMode(.defaultMode, 1.0, true)
  }
  return exitState.snapshot().code
}

private func printUsageAndExit(_ code: Int32) -> Never {
  fputs(
    """
    Usage:
      RollServer --probe-permissions
      RollServer --request-permission <accessibility|screen-recording> [--open-settings]
      RollServer --supervise [--control-socket <path>] -- <command> [args...]
    """,
    stderr
  )
  exit(code)
}

Darwin.signal(SIGPIPE, SIG_IGN)

let args = Array(CommandLine.arguments.dropFirst())
if args.isEmpty {
  printUsageAndExit(2)
}

switch args[0] {
case "--probe-permissions":
  let data = encodeJsonLine(probePermissions())
  FileHandle.standardOutput.write(data)
  exit(0)
case "--request-permission":
  guard args.count >= 2 else { printUsageAndExit(2) }
  let permission = args[1]
  let openSettings = args.contains("--open-settings")
  if !requestPermission(permission, openSettings: openSettings) {
    let err = ControlResponse(
      ok: false,
      pid: nil,
      bundleId: nil,
      requested: nil,
      permissions: nil,
      error: "unsupported_permission"
    )
    FileHandle.standardOutput.write(encodeJsonLine(err))
    exit(2)
  }
  let res = ControlResponse(
    ok: true,
    pid: getpid(),
    bundleId: Bundle.main.bundleIdentifier ?? "com.roll-agent.server",
    requested: permission,
    permissions: probePermissions(),
    error: nil
  )
  FileHandle.standardOutput.write(encodeJsonLine(res))
  exit(0)
case "--supervise":
  var controlSocket: String?
  var idx = 1
  while idx < args.count {
    if args[idx] == "--" {
      idx += 1
      break
    }
    if args[idx] == "--control-socket", idx + 1 < args.count {
      controlSocket = args[idx + 1]
      idx += 2
      continue
    }
    fputs("RollServer: unknown option \(args[idx])\n", stderr)
    printUsageAndExit(2)
  }
  let childArgs = Array(args[idx...])
  let exitCode = runSupervise(controlSocket: controlSocket, childArgs: childArgs)
  exit(exitCode)
default:
  printUsageAndExit(2)
}
