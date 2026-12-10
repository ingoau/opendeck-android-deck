package io.github.ingoau.androiddeck;

import android.content.Context;
import android.net.nsd.NsdManager;
import android.net.nsd.NsdServiceInfo;
import android.util.Log;

import java.net.InetSocketAddress;
import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** Finds computers running the plugin via mDNS (_androiddeck._tcp). */
final class Discovery {
    private static final String TAG = "AndroidDeck";
    private static final String SERVICE_TYPE = "_androiddeck._tcp.";

    private final NsdManager nsd;
    private final Map<String, InetSocketAddress> found = new LinkedHashMap<>();
    private final ArrayDeque<NsdServiceInfo> toResolve = new ArrayDeque<>();
    private boolean resolving;
    private NsdManager.DiscoveryListener listener;

    Discovery(Context context) {
        nsd = (NsdManager) context.getSystemService(Context.NSD_SERVICE);
    }

    synchronized List<InetSocketAddress> hosts() {
        return new ArrayList<>(found.values());
    }

    synchronized void start() {
        if (listener != null || nsd == null) return;
        listener = new NsdManager.DiscoveryListener() {
            @Override public void onDiscoveryStarted(String type) {}
            @Override public void onDiscoveryStopped(String type) {}
            @Override public void onStartDiscoveryFailed(String type, int error) {
                Log.d(TAG, "mDNS discovery failed: " + error);
                synchronized (Discovery.this) { listener = null; }
            }
            @Override public void onStopDiscoveryFailed(String type, int error) {}
            @Override public void onServiceFound(NsdServiceInfo info) {
                synchronized (Discovery.this) {
                    toResolve.add(info);
                    resolveNext();
                }
            }
            @Override public void onServiceLost(NsdServiceInfo info) {
                synchronized (Discovery.this) { found.remove(info.getServiceName()); }
            }
        };
        nsd.discoverServices(SERVICE_TYPE, NsdManager.PROTOCOL_DNS_SD, listener);
    }

    synchronized void stop() {
        if (listener == null) return;
        try {
            nsd.stopServiceDiscovery(listener);
        } catch (Exception ignored) {
        }
        listener = null;
        toResolve.clear();
    }

    // NsdManager only resolves one service at a time.
    private void resolveNext() {
        if (resolving || toResolve.isEmpty()) return;
        resolving = true;
        nsd.resolveService(toResolve.poll(), new NsdManager.ResolveListener() {
            @Override public void onResolveFailed(NsdServiceInfo info, int error) {
                done();
            }
            @Override public void onServiceResolved(NsdServiceInfo info) {
                synchronized (Discovery.this) {
                    if (info.getHost() != null) {
                        found.put(info.getServiceName(), new InetSocketAddress(info.getHost(), info.getPort()));
                    }
                }
                done();
            }
            private void done() {
                synchronized (Discovery.this) {
                    resolving = false;
                    resolveNext();
                }
            }
        });
    }
}
