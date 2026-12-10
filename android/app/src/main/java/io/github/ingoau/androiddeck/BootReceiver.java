package io.github.ingoau.androiddeck;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Opens the deck when the device boots, so a dedicated device needs no interaction. */
public class BootReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context context, Intent intent) {
        if (!Intent.ACTION_BOOT_COMPLETED.equals(intent.getAction())) return;
        Intent start = new Intent(context, DeckActivity.class);
        start.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        context.startActivity(start);
    }
}
