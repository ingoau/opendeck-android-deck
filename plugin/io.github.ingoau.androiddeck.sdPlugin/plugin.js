// OpenDeck device plugin: exposes Android devices running the Android Deck app as
// stream controllers. No dependencies; needs Node.js 22+ (for the global WebSocket).
//
// OpenDeck <-> plugin: OpenAction WebSocket protocol.
// Plugin <-> app: newline-delimited JSON over TCP on PORT.
//   - USB: the app connects to 127.0.0.1 on the device, forwarded here by `adb reverse`
//     (kept set up automatically). Loopback connections are trusted, and are used to
//     hand the app a pairing secret plus this computer's addresses.
//   - Network: the app connects over the LAN and must answer an HMAC challenge with
//     that secret. The plugin also advertises itself over mDNS (_androiddeck._tcp).
// While the computer's screen is locked, the app blanks its screen and key presses
// are ignored.

"use strict";

const net = require("node:net");
const os = require("node:os");
const crypto = require("node:crypto");
const { execFile, spawn } = require("node:child_process");

const PORT = Number(process.env.ANDROID_DECK_PORT) || 28660;
const NETWORK = process.env.ANDROID_DECK_NETWORK !== "0";
const HOST = process.env.ANDROID_DECK_HOST || (NETWORK ? "0.0.0.0" : "127.0.0.1");
const NAMESPACE = "AD";
const ADB = process.env.ANDROID_DECK_ADB || "adb";
const ADB_POLL_MS = 3000;
const DEBUG = Boolean(process.env.ANDROID_DECK_DEBUG);
const SERVICE_TYPE = "_androiddeck._tcp";
const FOLLOW_LOCK = process.env.ANDROID_DECK_LOCK !== "0";
const LOCK_POLL_MS = 1000;

const log = (...args) => console.log(new Date().toISOString(), ...args);

// ---- OpenDeck connection ---------------------------------------------------

const args = {};
for (let i = 2; i < process.argv.length - 1; i++) {
	if (process.argv[i].startsWith("-")) args[process.argv[i].slice(1)] = process.argv[i + 1];
}
if (!args.port || !args.pluginUUID || !args.registerEvent) {
	console.error("Expected -port, -pluginUUID and -registerEvent arguments from OpenDeck");
	process.exit(1);
}
if (typeof WebSocket !== "function") {
	console.error(`Node.js 22 or newer is required (running ${process.version})`);
	process.exit(1);
}

const ws = new WebSocket(`ws://127.0.0.1:${args.port}`);
const openDeckQueue = [];
let openDeckReady = false;

function sendToOpenDeck(message) {
	if (openDeckReady) ws.send(JSON.stringify(message));
	else openDeckQueue.push(message);
}

// The pairing secret lives in OpenDeck's global settings for this plugin.
let resolveSecret;
const secret = new Promise((resolve) => (resolveSecret = resolve));

ws.addEventListener("open", () => {
	ws.send(JSON.stringify({ event: args.registerEvent, uuid: args.pluginUUID }));
	openDeckReady = true;
	for (const message of openDeckQueue.splice(0)) ws.send(JSON.stringify(message));
	sendToOpenDeck({ event: "getGlobalSettings", context: args.pluginUUID });
	log("Connected to OpenDeck");
});

ws.addEventListener("close", () => {
	log("OpenDeck connection closed, exiting");
	process.exit(0);
});

ws.addEventListener("error", (e) => log("OpenDeck socket error:", e.message ?? e));

let globalSettings = null;

ws.addEventListener("message", (event) => {
	let message;
	try {
		message = JSON.parse(event.data);
	} catch {
		return;
	}

	if (message.event === "didReceiveGlobalSettings") {
		if (globalSettings) return;
		globalSettings = message.payload?.settings ?? {};
		if (typeof globalSettings.secret !== "string" || globalSettings.secret.length < 32) {
			globalSettings.secret = crypto.randomBytes(32).toString("hex");
			sendToOpenDeck({ event: "setGlobalSettings", context: args.pluginUUID, payload: globalSettings });
			log("Generated a new pairing secret");
		}
		resolveSecret(globalSettings.secret);
		return;
	}

	const device = devices.get(message.device);
	if (!device) return;

	switch (message.event) {
		case "setImage":
			if (message.controller && message.controller !== "Keypad") return;
			if (message.position == null) {
				device.images.clear();
				device.send({ type: "clear" });
			} else {
				if (message.image) device.images.set(message.position, message.image);
				else device.images.delete(message.position);
				device.send({ type: "image", pos: message.position, data: stripDataUri(message.image) });
			}
			break;
		case "setBrightness":
			device.brightness = message.brightness;
			device.send({ type: "brightness", value: message.brightness });
			break;
	}
});

function stripDataUri(image) {
	if (!image) return null;
	const comma = image.indexOf(",");
	return comma === -1 ? image : image.slice(comma + 1);
}

// ---- Device connections ----------------------------------------------------

/** @type {Map<string, Device>} keyed by OpenDeck device id */
const devices = new Map();

class Device {
	constructor(socket, hello, transport) {
		this.socket = socket;
		this.transport = transport;
		const rawId = String(hello.id || socket.remoteAddress || "unknown").replace(/[^A-Za-z0-9_-]/g, "");
		this.id = `${NAMESPACE}-${rawId}`;
		this.name = String(hello.name || "Android Deck").slice(0, 64);
		this.rows = clamp(hello.rows, 1, 16, 3);
		this.columns = clamp(hello.cols, 1, 16, 5);
		this.images = new Map();
		this.brightness = null;
		this.pressed = new Set();
	}

	send(message) {
		if (!this.socket.destroyed) this.socket.write(JSON.stringify(message) + "\n");
	}

	register() {
		sendToOpenDeck({
			event: "registerDevice",
			payload: { id: this.id, name: this.name, rows: this.rows, columns: this.columns, encoders: 0, touchpoints: 0, type: 0 },
		});
		// Ask OpenDeck to redraw every key so the app gets fresh images.
		setTimeout(() => sendToOpenDeck({ event: "rerenderImages", payload: this.id }), 250);
	}
}

function clamp(value, min, max, fallback) {
	const n = Number(value);
	return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function isLoopback(address = "") {
	return address === "::1" || address.startsWith("127.") || address.startsWith("::ffff:127.");
}

function hmac(key, nonce) {
	return crypto.createHmac("sha256", key).update(nonce).digest("hex");
}

function safeEqual(a, b) {
	const x = Buffer.from(String(a));
	const y = Buffer.from(String(b));
	return x.length === y.length && crypto.timingSafeEqual(x, y);
}

/** IPv4 addresses the app can try when it's off USB. */
function lanAddresses() {
	const result = [];
	for (const addresses of Object.values(os.networkInterfaces())) {
		for (const a of addresses ?? []) {
			if (a.family === "IPv4" && !a.internal && !a.address.startsWith("169.254.")) result.push(a.address);
		}
	}
	return result;
}

const server = net.createServer((socket) => {
	socket.setNoDelay(true);
	socket.setKeepAlive(true, 5000);
	const trusted = isLoopback(socket.remoteAddress);
	const nonce = crypto.randomBytes(16).toString("hex");
	let device = null;
	let buffer = "";

	if (!trusted && !NETWORK) return socket.destroy();
	// Unauthenticated sockets get a few seconds to say hello.
	const helloTimer = setTimeout(() => socket.destroy(), 10000);
	socket.write(JSON.stringify({ type: "challenge", nonce }) + "\n");

	socket.on("data", (chunk) => {
		buffer += chunk.toString("utf8");
		if (buffer.length > 1 << 20) return socket.destroy();
		let newline;
		while ((newline = buffer.indexOf("\n")) !== -1) {
			const line = buffer.slice(0, newline).trim();
			buffer = buffer.slice(newline + 1);
			if (!line) continue;
			let message;
			try {
				message = JSON.parse(line);
			} catch {
				continue;
			}
			handle(message).catch((e) => log("Error handling message:", e.message));
		}
	});

	async function handle(message) {
		if (message.type === "hello") {
			if (device) return;
			const key = await secret;
			if (!trusted && !safeEqual(message.auth, hmac(key, nonce))) {
				log(`Rejected unpaired connection from ${socket.remoteAddress}`);
				socket.write(JSON.stringify({ type: "unpaired" }) + "\n");
				return socket.end();
			}
			clearTimeout(helloTimer);
			device = new Device(socket, message, trusted ? "USB" : `network ${socket.remoteAddress.replace(/^::ffff:/, "")}`);
			const previous = devices.get(device.id);
			if (previous) {
				// Same device reconnecting: keep its cached state and drop the stale socket.
				device.images = previous.images;
				device.brightness = previous.brightness;
				previous.socket.destroy();
			}
			devices.set(device.id, device);
			log(`Device connected via ${device.transport}: ${device.id} "${device.name}" ${device.columns}x${device.rows}`);
			if (trusted && NETWORK) {
				device.send({ type: "pair", secret: key, port: PORT, hosts: lanAddresses(), name: os.hostname() });
			}
			device.send({ type: "welcome", device: device.id, transport: trusted ? "usb" : "network" });
			for (const [pos, image] of device.images) device.send({ type: "image", pos, data: stripDataUri(image) });
			if (device.brightness != null) device.send({ type: "brightness", value: device.brightness });
			device.send({ type: "lock", locked: screenLocked });
			device.register();
			return;
		}
		if (!device) return;
		const position = Number(message.pos);
		if (!Number.isInteger(position) || position < 0 || position >= device.rows * device.columns) return;
		if (DEBUG) log(`${device.id} ${message.type} ${position}${screenLocked ? " (locked)" : ""}`);
		if (message.type === "down") {
			// Ignored while the computer is locked, even if the app didn't blank itself.
			if (screenLocked || device.pressed.has(position)) return;
			device.pressed.add(position);
			sendToOpenDeck({ event: "keyDown", payload: { device: device.id, position } });
		} else if (message.type === "up") {
			// Releases always go through for keys that went down, so nothing stays held.
			if (!device.pressed.delete(position)) return;
			sendToOpenDeck({ event: "keyUp", payload: { device: device.id, position } });
		}
	}

	socket.on("close", () => {
		clearTimeout(helloTimer);
		if (device && devices.get(device.id) === device) {
			devices.delete(device.id);
			sendToOpenDeck({ event: "deregisterDevice", payload: device.id });
			log(`Device disconnected: ${device.id}`);
		}
	});
	socket.on("error", () => {});
});

server.on("error", (e) => {
	log(`Could not listen on ${HOST}:${PORT}: ${e.message}`);
	process.exit(1);
});
server.listen(PORT, HOST, () => {
	log(`Listening for Android Deck apps on ${HOST}:${PORT}${NETWORK ? ` (LAN: ${lanAddresses().join(", ") || "none"})` : ""}`);
	if (NETWORK) advertise();
});

// Ping connected apps so dead links are noticed promptly.
setInterval(() => {
	for (const device of devices.values()) device.send({ type: "ping" });
}, 5000);

// ---- Screen lock -------------------------------------------------------------

let screenLocked = false;

/** Resolves to true/false, or null if the lock state can't be read on this OS. */
function readScreenLocked() {
	return new Promise((resolve) => {
		const run = (file, argv, parse) =>
			execFile(file, argv, { timeout: 3000, windowsHide: true }, (error, stdout) => resolve(error ? null : parse(stdout)));
		switch (process.platform) {
			case "darwin":
				// The console session gets CGSSessionScreenIsLocked while the lock screen is up.
				return run("ioreg", ["-n", "Root", "-d1", "-a"], (out) => /<key>CGSSessionScreenIsLocked<\/key>\s*<true\/>/.test(out));
			case "linux":
				return run("loginctl", ["show-session", process.env.XDG_SESSION_ID || "auto", "-p", "LockedHint", "--value"], (out) =>
					out.trim() === "yes" ? true : out.trim() === "no" ? false : null);
			case "win32":
				// LogonUI runs while the lock screen is shown.
				return run("tasklist", ["/FI", "IMAGENAME eq LogonUI.exe", "/NH"], (out) => /LogonUI\.exe/i.test(out));
			default:
				return resolve(null);
		}
	});
}

(async function lockLoop() {
	if (!FOLLOW_LOCK) return;
	const locked = await readScreenLocked();
	if (locked == null) return log("Can't read the screen lock state on this system; screen lock won't be followed");
	if (locked !== screenLocked) {
		screenLocked = locked;
		log(locked ? "Computer locked: blanking devices" : "Computer unlocked");
		for (const device of devices.values()) device.send({ type: "lock", locked });
	}
	setTimeout(lockLoop, process.platform === "win32" ? 2000 : LOCK_POLL_MS);
})();

// ---- mDNS advertisement ----------------------------------------------------

// Uses the OS's own mDNS publisher. The `read` keeps it tied to this process: when
// we exit (even if killed), stdin closes and the publisher is stopped.
function advertise() {
	const name = `OpenDeck on ${os.hostname().replace(/\.local$/, "")}`.slice(0, 63);
	const tools = {
		darwin: ["dns-sd", ["-R", name, SERVICE_TYPE, "local", String(PORT)]],
		linux: ["avahi-publish-service", [name, SERVICE_TYPE, String(PORT)]],
	};
	const tool = tools[process.platform];
	if (!tool) return log("mDNS advertising isn't supported on this OS; the app will use the addresses it got over USB");
	const quoted = [tool[0], ...tool[1]].map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(" ");
	const child = spawn("sh", ["-c", `${quoted} >/dev/null 2>&1 & pid=$!; read _; kill $pid`], { stdio: ["pipe", "ignore", "ignore"] });
	child.on("error", () => log(`Could not run ${tool[0]}; mDNS advertising disabled`));
	child.on("exit", (code) => code && log(`${tool[0]} exited (${code}); mDNS advertising disabled`));
	process.on("exit", () => child.stdin.end());
	log(`Advertising "${name}" as ${SERVICE_TYPE}`);
}

// ---- adb reverse upkeep ----------------------------------------------------

let adbMissingLogged = false;

function adb(argv) {
	return new Promise((resolve) => {
		execFile(ADB, argv, { timeout: 5000 }, (error, stdout) => {
			if (error && error.code === "ENOENT") {
				if (!adbMissingLogged) log(`adb not found ("${ADB}"); USB devices won't be set up automatically`);
				adbMissingLogged = true;
			}
			resolve(error ? null : stdout);
		});
	});
}

async function ensureReverse() {
	const list = await adb(["devices"]);
	if (list == null) return;
	const serials = list
		.split("\n")
		.slice(1)
		.map((line) => line.trim().split(/\s+/))
		.filter((parts) => parts[1] === "device")
		.map((parts) => parts[0]);
	const want = `tcp:${PORT} tcp:${PORT}`;
	for (const serial of serials) {
		const current = await adb(["-s", serial, "reverse", "--list"]);
		if (current == null || current.includes(want)) continue;
		if ((await adb(["-s", serial, "reverse", `tcp:${PORT}`, `tcp:${PORT}`])) != null) log(`adb reverse set up for ${serial}`);
	}
}

(async function adbLoop() {
	try {
		await ensureReverse();
	} catch (e) {
		log("adb check failed:", e.message);
	}
	setTimeout(adbLoop, ADB_POLL_MS);
})();
