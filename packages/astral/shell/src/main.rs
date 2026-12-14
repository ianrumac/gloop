//! Astral's native window.
//!
//! One command: it starts the Astral server (the agent and the Hypen
//! engine) as a child process, waits for it to come up, and opens a native
//! window on it — the Hypen desktop renderer with no browser chrome around
//! it. Closing the window stops the server.
//!
//! The window is only a renderer. Everything on screen is `.hypen` source
//! the server parses at runtime, so the interface changes without this
//! binary being rebuilt.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, ExitCode, Stdio};
use std::time::{Duration, Instant};

use hypen_renderer_desktop::{DesktopApp, DeviceConfig, RemoteOptions, Shortcut};

const HELP: &str = "astral — a canvas for the agent

  astral [options]

  --dir <path>      project directory (default: current directory)
  --port <n>        port for the server (default: a free one)
  --model <id>      OpenRouter model
  --demo            run without a model, with canned answers
  --resume [id]     continue the most recent conversation, or the one named
  --reset-shell     restore the stock chat interface
  --connect <url>   attach to a server that is already running (ws://host:port)
                    instead of starting one

The server is `astral-server` next to this binary if there is one, else the
path in ASTRAL_SERVER, else the TypeScript entry point run with `bun`.";

/// The server process, stopped when the window closes — including when the
/// renderer's event loop ends the process without unwinding `main`.
struct Server(Child);

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn main() -> ExitCode {
    env_logger::Builder::from_env(env_logger::Env::default().default_filter_or("warn")).init();

    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!("{HELP}");
        return ExitCode::SUCCESS;
    }

    // `astral --check-shader <file>`: compile a GpuCanvas shader exactly as
    // the window would and print what is wrong with it. The server calls
    // this when the render agent saves one, so compile errors go back to the
    // agent instead of leaving a blank canvas.
    if let Some(path) = value_of(&args, "--check-shader") {
        let source = match std::fs::read_to_string(&path) {
            Ok(source) => source,
            Err(error) => {
                eprintln!("cannot read {path}: {error}");
                return ExitCode::from(2);
            }
        };
        return match hypen_renderer_desktop::gpu_canvas::validate(&source) {
            Ok(()) => ExitCode::SUCCESS,
            Err(message) => {
                println!("{message}");
                ExitCode::FAILURE
            }
        };
    }

    let (url, server) = match value_of(&args, "--connect") {
        Some(url) => (url, None),
        None => match start_server(&args) {
            Ok((url, server)) => (url, Some(server)),
            Err(message) => {
                eprintln!("astral: {message}");
                return ExitCode::FAILURE;
            }
        },
    };

    // Geist (SIL Open Font License, see fonts/OFL.txt) travels in the
    // binary, so the window looks the same on every machine.
    DesktopApp::new()
        .title("Astral")
        // The default theme's background, so the window never flashes white
        // where the interface has not been drawn yet.
        .background(15, 15, 14)
        // No system title bar or buttons, on any platform: the interface
        // draws its own (the top bar is the drag region, with close /
        // minimise / maximise buttons), told to by ASTRAL_CHROMELESS below.
        .chromeless(true)
        .size(1280, 820)
        .font(include_bytes!("../fonts/Geist-Regular.ttf").as_slice())
        .font(include_bytes!("../fonts/Geist-Medium.ttf").as_slice())
        .font(include_bytes!("../fonts/Geist-SemiBold.ttf").as_slice())
        .font(include_bytes!("../fonts/Geist-Bold.ttf").as_slice())
        .default_font("Geist")
        // Cmd/Ctrl+D dictates into the composer (press again to finish);
        // Cmd/Ctrl+Shift+D enters or leaves voice mode; Cmd/Ctrl+N starts
        // a new thread.
        .shortcut(Shortcut::cmd("d"), "dictate", None)
        .shortcut(
            Shortcut { key: "d".into(), cmd_or_ctrl: true, shift: true, alt: false },
            "voiceMode",
            None,
        )
        .shortcut(Shortcut::cmd("n"), "newThread", None)
        .shortcut(Shortcut::cmd(","), "settings", None)
        .shortcut(Shortcut::cmd("="), "zoomIn", None)
        .shortcut(Shortcut::cmd("-"), "zoomOut", None)
        .shortcut(Shortcut::cmd("0"), "zoomReset", None)
        .shortcut(Shortcut::plain("Escape"), "voiceStop", None)
        .connect_with(url, "App", RemoteOptions::default().device(Some(microphone())))
        .run();

    drop(server);
    ExitCode::SUCCESS
}

/// The one device capability Astral uses: the microphone, for dictation.
///
/// This window is Astral's own front end to its own local server, so the
/// renderer's per-use consent dialog ("ws://127.0.0.1 wants to record…")
/// is pre-granted. The OS permission prompt and the recording indicator
/// with its Stop button still appear, and the grant only holds for a
/// loopback server — `--connect` to another machine is prompted as usual.
fn microphone() -> DeviceConfig {
    DeviceConfig::native()
        .capabilities(&["mic.record"])
        .pregrant(&["mic.record"])
}

fn value_of(args: &[String], flag: &str) -> Option<String> {
    let at = args.iter().position(|a| a == flag)?;
    args.get(at + 1).filter(|v| !v.starts_with("--")).cloned()
}

/// Start the server on `--port` (or a free port) and wait until it answers.
fn start_server(args: &[String]) -> Result<(String, Server), String> {
    let port = match value_of(args, "--port") {
        Some(p) => p.parse::<u16>().map_err(|_| format!("--port {p} is not a port"))?,
        None => free_port()?,
    };

    let mut command = server_command()?;
    // Everything but the window's own flags is the server's.
    let mut passthrough = Vec::new();
    let mut skip = false;
    for (i, arg) in args.iter().enumerate() {
        if skip {
            skip = false;
            continue;
        }
        if arg == "--port" {
            skip = args.get(i + 1).is_some_and(|v| !v.starts_with("--"));
            continue;
        }
        passthrough.push(arg.clone());
    }
    command.args(passthrough).arg("--port").arg(port.to_string());
    // The server exits when its stdin closes. The pipe's other end lives in
    // `Child` for as long as this process does, so the server also stops if
    // the window is killed and `Server::drop` never runs.
    command.env("ASTRAL_EXIT_WITH_PARENT", "1").stdin(Stdio::piped());
    // Tell the interface it owns the window chrome: it shows its own buttons.
    command.env("ASTRAL_CHROMELESS", "1");
    // And where this binary is, so it can ask it to check a shader.
    if let Ok(exe) = std::env::current_exe() {
        command.env("ASTRAL_SHELL", exe);
    }

    let child = command
        .spawn()
        .map_err(|e| format!("could not start the server ({:?}): {e}", command.get_program()))?;
    let mut server = Server(child);

    let deadline = Instant::now() + Duration::from_secs(30);
    loop {
        if let Ok(Some(status)) = server.0.try_wait() {
            // It printed its own reason (a missing API key, a taken port).
            return Err(format!("the server exited before it was ready ({status})"));
        }
        if is_healthy(port) {
            return Ok((format!("ws://127.0.0.1:{port}"), server));
        }
        if Instant::now() > deadline {
            return Err(format!("the server did not come up on port {port} within 30s"));
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// How to run the server: a compiled `astral-server` beside this binary,
/// `ASTRAL_SERVER`, or the TypeScript entry point of the checkout this
/// binary was built from.
fn server_command() -> Result<Command, String> {
    let name = if cfg!(windows) { "astral-server.exe" } else { "astral-server" };
    let beside = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(|dir| dir.join(name)));
    if let Some(path) = beside.filter(|p| p.is_file()) {
        return Ok(Command::new(path));
    }
    if let Some(path) = std::env::var_os("ASTRAL_SERVER").map(PathBuf::from) {
        if !path.is_file() {
            return Err(format!("ASTRAL_SERVER points at {}, which is not a file", path.display()));
        }
        return Ok(runner_for(path));
    }
    let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../bin/astral.ts");
    if script.is_file() {
        return Ok(runner_for(script));
    }
    Err(format!(
        "no server found: put {name} next to this binary, or set ASTRAL_SERVER to it (or to bin/astral.ts)"
    ))
}

/// A script is run with `bun`; anything else is run directly.
fn runner_for(path: PathBuf) -> Command {
    let is_script = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| matches!(e, "ts" | "js" | "mjs"));
    if is_script {
        let mut command = Command::new("bun");
        command.arg(path);
        command
    } else {
        Command::new(path)
    }
}

fn free_port() -> Result<u16, String> {
    TcpListener::bind(("127.0.0.1", 0))
        .and_then(|listener| listener.local_addr())
        .map(|addr| addr.port())
        .map_err(|e| format!("could not find a free port: {e}"))
}

/// True once the Hypen server on `port` answers its health endpoint.
fn is_healthy(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) else {
        return false;
    };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(800)));
    let request = format!("GET /__hypen__/health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let mut response = String::new();
    let _ = stream.read_to_string(&mut response);
    response.contains("hypen-remote")
}
