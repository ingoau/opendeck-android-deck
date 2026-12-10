package io.github.ingoau.androiddeck;

import android.content.Context;
import android.content.SharedPreferences;

import org.json.JSONArray;
import org.json.JSONObject;

import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;

import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/** The secret and computer addresses the plugin hands over while connected over USB. */
final class Pairing {
    private final SharedPreferences prefs;

    Pairing(Context context) {
        prefs = context.getSharedPreferences("pairing", Context.MODE_PRIVATE);
    }

    boolean isPaired() {
        return prefs.getString("secret", null) != null;
    }

    String computerName() {
        return prefs.getString("name", "your computer");
    }

    void save(JSONObject pair) {
        JSONArray hosts = pair.optJSONArray("hosts");
        StringBuilder joined = new StringBuilder();
        for (int i = 0; hosts != null && i < hosts.length(); i++) {
            if (joined.length() > 0) joined.append(',');
            joined.append(hosts.optString(i));
        }
        prefs.edit()
                .putString("secret", pair.optString("secret"))
                .putInt("port", pair.optInt("port", DeckActivity.PORT))
                .putString("hosts", joined.toString())
                .putString("name", pair.optString("name", "your computer"))
                .apply();
    }

    /** Last addresses the computer reported, for when mDNS isn't available. */
    List<InetSocketAddress> knownHosts() {
        List<InetSocketAddress> result = new ArrayList<>();
        String hosts = prefs.getString("hosts", "");
        int port = prefs.getInt("port", DeckActivity.PORT);
        for (String host : hosts.split(",")) {
            if (!host.isEmpty()) result.add(InetSocketAddress.createUnresolved(host, port));
        }
        return result;
    }

    /** Answer to the plugin's challenge: hex HMAC-SHA256 of the nonce, keyed by the secret. */
    String answer(String nonce) {
        String secret = prefs.getString("secret", null);
        if (secret == null || nonce == null) return null;
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(secret.getBytes(StandardCharsets.UTF_8), "HmacSHA256"));
            byte[] digest = mac.doFinal(nonce.getBytes(StandardCharsets.UTF_8));
            StringBuilder hex = new StringBuilder();
            for (byte b : digest) hex.append(String.format("%02x", b));
            return hex.toString();
        } catch (Exception e) {
            return null;
        }
    }
}
