// MyOS Hotkey — фоновая программа: по ⌃⌥⎋ открывает MyOS в Терминале
// или поднимает уже открытое окно MyOS наверх. Без иконки в Доке.
import Cocoa
import Carbon

let myos = "/opt/homebrew/bin/myos"
let tmuxBin = "/opt/homebrew/bin/tmux"

func log(_ s: String) {
    let line = "\(Date()) \(s)\n"
    let url = URL(fileURLWithPath: NSHomeDirectory() + "/.myos/hotkey.log")
    if let h = try? FileHandle(forWritingTo: url) { h.seekToEndOfFile(); h.write(line.data(using: .utf8)!); h.closeFile() }
    else { try? line.write(to: url, atomically: true, encoding: .utf8) }
}

// терминалы (tty), где сейчас открыт MyOS
func myosTTYs() -> [String] {
    let p = Process()
    p.executableURL = URL(fileURLWithPath: tmuxBin)
    p.arguments = ["-L", "myos", "list-clients", "-F", "#{client_tty}"]
    let out = Pipe(); p.standardOutput = out; p.standardError = Pipe()
    do { try p.run() } catch { return [] }
    p.waitUntilExit()
    let s = String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
    return s.split(separator: "\n").map(String.init).filter { !$0.isEmpty }
}

// окно на весь экран (без меню и Дока), в координатах AppleScript
func screenBounds() -> String {
    guard let main = NSScreen.screens.first else { return "{0, 25, 1440, 900}" }
    let full = main.frame, vis = main.visibleFrame
    let top = full.height - (vis.origin.y + vis.height)
    return "{\(Int(vis.origin.x)), \(Int(top)), \(Int(vis.origin.x + vis.width)), \(Int(top + vis.height))}"
}

func launch() {
    let ttys = myosTTYs()
    let list = ttys.map { "\"\($0)\"" }.joined(separator: ", ")
    let src = """
    set myTTYs to {\(list)}
    tell application "Terminal"
      repeat with w in windows
        repeat with t in tabs of w
          if myTTYs contains (tty of t) then
            set miniaturized of w to false
            set selected tab of w to t
            set index of w to 1
            activate
            return "focused"
          end if
        end repeat
      end repeat
      do script "exec \(myos)"
      set bounds of front window to \(screenBounds())
      activate
      return "opened"
    end tell
    """
    var err: NSDictionary?
    let res = NSAppleScript(source: src)?.executeAndReturnError(&err)
    if let err = err { log("ошибка AppleScript: \(err)") } else { log("⌃⌥⎋ → \(res?.stringValue ?? "?")") }
}

// ⌃⌥⎋ через Carbon: работает без разрешения «Универсальный доступ»
var hotKeyRef: EventHotKeyRef?
var spec = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
InstallEventHandler(GetApplicationEventTarget(), { _, _, _ in
    DispatchQueue.main.async { launch() }
    return noErr
}, 1, &spec, nil, nil)
let status = RegisterEventHotKey(UInt32(kVK_Escape), UInt32(controlKey | optionKey),
                                 EventHotKeyID(signature: OSType(0x4D594F53), id: 1),
                                 GetApplicationEventTarget(), 0, &hotKeyRef)
log(status == noErr ? "запущен, жду ⌃⌥⎋" : "не удалось занять ⌃⌥⎋ (код \(status)) — сочетание занято другой программой")

// то же действие по сигналу: kill -USR1 <pid> (для проверки и для скриптов)
signal(SIGUSR1, SIG_IGN)
let usr1 = DispatchSource.makeSignalSource(signal: SIGUSR1, queue: .main)
usr1.setEventHandler { launch() }
usr1.resume()

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
app.run()
