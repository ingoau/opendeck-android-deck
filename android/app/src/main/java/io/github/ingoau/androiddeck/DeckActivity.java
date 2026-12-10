package io.github.ingoau.androiddeck;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.Base64;
import android.util.Log;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.TextView;

import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Full-screen grid of keys. Connects to the Android Deck OpenDeck plugin on
 * 127.0.0.1:{@link #PORT} (forwarded to the computer by adb reverse), shows the key
 * images it sends and reports touches back.
 */
public class DeckActivity extends Activity {
    private static final String TAG = "AndroidDeck";
    static final int PORT = 28660;
    static final int ROWS = 3;
    static final int COLS = 5;
    private static final int RETRY_MS = 1500;
    private static final int READ_TIMEOUT_MS = 15000; // plugin pings every 5 s

    private final Handler ui = new Handler(Looper.getMainLooper());
    private final ImageView[] keys = new ImageView[ROWS * COLS];
    private FrameLayout root;
    private TextView status;
    private View lockOverlay;
    private boolean locked;
    private float brightness = WindowManager.LayoutParams.BRIGHTNESS_OVERRIDE_NONE;
    private volatile boolean running;
    private volatile Socket socket;
    private volatile OutputStream out;
    private Thread worker;
    private Pairing pairing;
    private Discovery discovery;
    // One writer thread keeps key-down/key-up messages in order.
    private final ExecutorService sender = Executors.newSingleThreadExecutor();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);

        pairing = new Pairing(this);
        discovery = new Discovery(this);

        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        for (int i = 0; i < keys.length; i++) {
            ImageView key = new ImageView(this);
            key.setScaleType(ImageView.ScaleType.FIT_CENTER);
            key.setBackground(emptyKeyBackground());
            key.setClipToOutline(true);
            final int pos = i;
            key.setOnTouchListener(new KeyTouch(pos));
            keys[i] = key;
            root.addView(key);
        }
        // Covers the keys (and swallows touches) while the computer is locked.
        lockOverlay = new View(this);
        lockOverlay.setBackgroundColor(Color.BLACK);
        lockOverlay.setClickable(true);
        lockOverlay.setVisibility(View.GONE);
        root.addView(lockOverlay, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT, FrameLayout.LayoutParams.MATCH_PARENT));
        status = new TextView(this);
        status.setTextColor(0xFFB0B0B0);
        status.setTextSize(14);
        status.setBackgroundColor(0xCC000000);
        status.setPadding(24, 12, 24, 12);
        FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT,
                Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
        root.addView(status, lp);
        // Re-lay out the keys only when the size actually changes; doing it on every layout
        // pass would request another layout and loop forever.
        root.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> {
            if (r - l != or - ol || b - t != ob - ot) root.post(() -> layoutKeys(r - l, b - t));
        });
        setContentView(root);
        setStatus("Waiting for OpenDeck…");
    }

    private static GradientDrawable emptyKeyBackground() {
        GradientDrawable d = new GradientDrawable();
        d.setColor(0xFF15171C);
        d.setCornerRadius(18);
        return d;
    }

    /** Lays the keys out as large equal squares, centred, with a small gap. */
    private void layoutKeys(int width, int height) {
        if (width == 0 || height == 0) return;
        int gap = Math.max(6, Math.min(width, height) / 60);
        int size = Math.min((width - gap * (COLS + 1)) / COLS, (height - gap * (ROWS + 1)) / ROWS);
        int left = (width - (size * COLS + gap * (COLS - 1))) / 2;
        int top = (height - (size * ROWS + gap * (ROWS - 1))) / 2;
        for (int i = 0; i < keys.length; i++) {
            int row = i / COLS, col = i % COLS;
            FrameLayout.LayoutParams p = (FrameLayout.LayoutParams) keys[i].getLayoutParams();
            p.width = size;
            p.height = size;
            p.leftMargin = left + col * (size + gap);
            p.topMargin = top + row * (size + gap);
            p.gravity = Gravity.TOP | Gravity.START;
            keys[i].setLayoutParams(p);
        }
    }

    @Override
    protected void onResume() {
        super.onResume();
        hideSystemUi();
        running = true;
        if (pairing.isPaired()) discovery.start();
        worker = new Thread(this::connectLoop, "deck-connection");
        worker.start();
    }

    @Override
    protected void onPause() {
        running = false;
        discovery.stop();
        closeSocket();
        if (worker != null) worker.interrupt();
        super.onPause();
    }

    @Override
    public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) hideSystemUi();
    }

    @SuppressWarnings("deprecation")
    private void hideSystemUi() {
        getWindow().getDecorView().setSystemUiVisibility(
                View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                        | View.SYSTEM_UI_FLAG_FULLSCREEN
                        | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                        | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                        | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN);
    }

    // ---- connection ------------------------------------------------------------

    private void connectLoop() {
        while (running) {
            // USB (adb reverse) first, then computers found via mDNS, then the last known addresses.
            List<InetSocketAddress> candidates = new ArrayList<>();
            candidates.add(new InetSocketAddress("127.0.0.1", PORT));
            if (pairing.isPaired()) {
                candidates.addAll(discovery.hosts());
                candidates.addAll(pairing.knownHosts());
            }
            for (InetSocketAddress target : candidates) {
                if (!running) break;
                session(target);
            }
            if (!running) break;
            setStatus(pairing.isPaired()
                    ? "Looking for OpenDeck on " + pairing.computerName() + "…"
                    : "Waiting for OpenDeck… Connect over USB once to pair for Wi-Fi.");
            ui.post(this::dimKeys);
            try {
                Thread.sleep(RETRY_MS);
            } catch (InterruptedException e) {
                break;
            }
        }
    }

    /** Runs one connection until it drops. Returns quietly if the host can't be reached. */
    private void session(InetSocketAddress target) {
        try (Socket s = new Socket()) {
            InetSocketAddress address = target.isUnresolved()
                    ? new InetSocketAddress(target.getHostString(), target.getPort())
                    : target;
            s.connect(address, target.getAddress() != null && target.getAddress().isLoopbackAddress() ? 1000 : 2000);
            s.setTcpNoDelay(true);
            s.setSoTimeout(READ_TIMEOUT_MS);
            BufferedReader in = new BufferedReader(new InputStreamReader(s.getInputStream(), StandardCharsets.UTF_8), 1 << 16);
            JSONObject challenge = new JSONObject(in.readLine());
            socket = s;
            out = s.getOutputStream();
            send(hello(pairing.answer(challenge.optString("nonce", null))));
            String line;
            while (running && (line = in.readLine()) != null) {
                handle(new JSONObject(line));
            }
        } catch (Exception e) {
            if (running) Log.d(TAG, "connection to " + target + ": " + e);
        } finally {
            out = null;
            socket = null;
        }
    }

    @SuppressLint("HardwareIds")
    private JSONObject hello(String auth) throws Exception {
        String id = Settings.Secure.getString(getContentResolver(), Settings.Secure.ANDROID_ID);
        if (id == null) id = Build.MODEL;
        JSONObject o = new JSONObject();
        o.put("type", "hello");
        o.put("id", id);
        o.put("name", "Android Deck (" + Build.MODEL + ")");
        o.put("rows", ROWS);
        o.put("cols", COLS);
        o.put("version", BuildConfig.VERSION_NAME);
        if (auth != null) o.put("auth", auth);
        return o;
    }

    private void handle(JSONObject msg) {
        switch (msg.optString("type")) {
            case "welcome":
                // A fresh session: drop images from any previous one; the plugin resends them.
                setStatus(null);
                ui.post(() -> {
                    for (ImageView k : keys) k.setImageBitmap(null);
                    undimKeys();
                });
                break;
            case "pair":
                pairing.save(msg);
                discovery.start();
                break;
            case "unpaired":
                Log.d(TAG, "computer rejected our pairing");
                break;
            case "image": {
                int pos = msg.optInt("pos", -1);
                if (pos < 0 || pos >= keys.length) return;
                Bitmap bmp = null;
                if (!msg.isNull("data")) {
                    byte[] bytes = Base64.decode(msg.optString("data"), Base64.DEFAULT);
                    bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.length);
                }
                final Bitmap image = bmp;
                ui.post(() -> keys[pos].setImageBitmap(image));
                break;
            }
            case "clear":
                ui.post(() -> {
                    for (ImageView k : keys) k.setImageBitmap(null);
                });
                break;
            case "brightness": {
                float value = Math.max(0.01f, Math.min(1f, msg.optInt("value", 100) / 100f));
                ui.post(() -> {
                    brightness = value;
                    applyBrightness();
                });
                break;
            }
            case "lock": {
                boolean value = msg.optBoolean("locked");
                ui.post(() -> {
                    locked = value;
                    lockOverlay.setVisibility(value ? View.VISIBLE : View.GONE);
                    applyBrightness();
                });
                break;
            }
            default:
                break; // ping and unknown messages
        }
    }

    /** Backlight off while locked, otherwise OpenDeck's brightness (or the system's). */
    private void applyBrightness() {
        WindowManager.LayoutParams p = getWindow().getAttributes();
        p.screenBrightness = locked ? 0f : brightness;
        getWindow().setAttributes(p);
    }

    private void send(JSONObject msg) {
        OutputStream o = out;
        if (o == null) return;
        byte[] bytes = (msg.toString() + "\n").getBytes(StandardCharsets.UTF_8);
        sender.execute(() -> {
            try {
                o.write(bytes);
                o.flush();
            } catch (Exception e) {
                closeSocket();
            }
        });
    }

    private void closeSocket() {
        Socket s = socket;
        if (s != null) {
            try {
                s.close();
            } catch (Exception ignored) {
            }
        }
    }

    private void setStatus(String text) {
        ui.post(() -> {
            status.setText(text);
            status.setVisibility(text == null ? View.GONE : View.VISIBLE);
        });
    }

    private void dimKeys() {
        for (ImageView k : keys) k.setAlpha(0.35f);
    }

    private void undimKeys() {
        for (ImageView k : keys) k.setAlpha(1f);
    }

    // ---- touch -------------------------------------------------------------------

    private class KeyTouch implements View.OnTouchListener {
        private final int pos;
        private boolean down;

        KeyTouch(int pos) {
            this.pos = pos;
        }

        @SuppressLint("ClickableViewAccessibility")
        @Override
        public boolean onTouch(View v, MotionEvent e) {
            switch (e.getActionMasked()) {
                case MotionEvent.ACTION_DOWN:
                    down = true;
                    v.animate().scaleX(0.92f).scaleY(0.92f).setDuration(60).start();
                    sendKey("down");
                    return true;
                case MotionEvent.ACTION_UP:
                case MotionEvent.ACTION_CANCEL:
                    if (down) {
                        down = false;
                        v.animate().scaleX(1f).scaleY(1f).setDuration(90).start();
                        sendKey("up");
                    }
                    return true;
                default:
                    return true;
            }
        }

        private void sendKey(String type) {
            try {
                JSONObject o = new JSONObject();
                o.put("type", type);
                o.put("pos", pos);
                send(o);
            } catch (Exception ignored) {
            }
        }
    }
}
