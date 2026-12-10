// OpenDeck device plugin: exposes Android devices running the Android Deck app as
// stream controllers. No dependencies; needs Node.js 22+ (for the global WebSocket).
//
// OpenDeck <-> plugin: OpenAction WebSocket protocol.
// Plugin <-> app: newline-delimited JSON over TCP on 127.0.0.1:PORT. The app reaches
// it over USB through `adb reverse`, which this plugin keeps set up automatically.

"use strict";

const net = require("node:net");
const { execFile } = require("node:child_process");

const PORT = Number(process.env.ANDROID_DECK_PORT) || 28660;
const HOST = process.env.ANDROID_DECK_HOST || "127.0.0.1";
const NAMESPACE = "AD";
const ADB = process.env.ANDROID_DECK_ADB || "adb";
const ADB_POLL_MS = 3000;
const DEBUG = Boolean(process.env.ANDROID_DECK_DEBUG);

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

ws.addEventListener("open", () => {
	ws.send(JSON.stringify({ event: args.registerEvent, uuid: args.pluginUUID }));
	openDeckReady = true;
	for (const message of openDeckQueue.splice(0)) ws.send(JSON.stringify(message));
	log("Connected to OpenDeck");
});

ws.addEventListener("close", () => {
	log("OpenDeck connection closed, exiting");
	process.exit(0);
});

ws.addEventListener("error", (e) => log("OpenDeck socket error:", e.message ?? e));

ws.addEventListener("message", (event) => {
	let message;
	try {
		message = JSON.parse(event.data);
	} catch {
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
	constructor(socket, hello) {
		this.socket = socket;
		const rawId = String(hello.id || socket.remoteAddress || "unknown").replace(/[^A-Za-z0-9_-]/g, "");
		this.id = `${NAMESPACE}-${rawId}`;
		this.name = String(hello.name || "Android Deck").slice(0, 64);
		this.rows = clamp(hello.rows, 1, 16, 3);
		this.columns = clamp(hello.cols, 1, 16, 5);
		this.images = new Map();
		this.brightness = null;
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

const server = net.createServer((socket) => {
	socket.setNoDelay(true);
	socket.setKeepAlive(true, 5000);
	let device = null;
	let buffer = "";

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
			handle(message);
		}
	});

	function handle(message) {
		if (message.type === "hello") {
			if (device) return;
			device = new Device(socket, message);
			const previous = devices.get(device.id);
			if (previous) {
				// Same device reconnecting: keep its cached state and drop the stale socket.
				device.images = previous.images;
				device.brightness = previous.brightness;
				previous.socket.destroy();
			}
			devices.set(device.id, device);
			log(`Device connected: ${device.id} "${device.name}" ${device.columns}x${device.rows}`);
			device.send({ type: "welcome", device: device.id });
			for (const [pos, image] of device.images) device.send({ type: "image", pos, data: stripDataUri(image) });
			if (device.brightness != null) device.send({ type: "brightness", value: device.brightness });
			device.register();
			return;
		}
		if (!device) return;
		const position = Number(message.pos);
		if (!Number.isInteger(position) || position < 0 || position >= device.rows * device.columns) return;
		if (DEBUG) log(`${device.id} ${message.type} ${position}`);
		if (message.type === "down") sendToOpenDeck({ event: "keyDown", payload: { device: device.id, position } });
		else if (message.type === "up") sendToOpenDeck({ event: "keyUp", payload: { device: device.id, position } });
	}

	socket.on("close", () => {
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
server.listen(PORT, HOST, () => log(`Listening for Android Deck apps on ${HOST}:${PORT}`));

// Ping connected apps so dead USB links are noticed promptly.
setInterval(() => {
	for (const device of devices.values()) device.send({ type: "ping" });
}, 5000);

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
