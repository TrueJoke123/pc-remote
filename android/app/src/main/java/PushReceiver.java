package kz.mypc.remote;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;

/** Сюда сервисы Google Play приносят уведомления. Больше никто прислать их не может: нужно разрешение c2dm SEND. */
public class PushReceiver extends BroadcastReceiver {
    @Override
    public void onReceive(Context c, Intent i) {
        try {
            if ("com.google.android.c2dm.intent.RECEIVE".equals(i.getAction())) {
                Push.show(c, i.getStringExtra("subtype"), i.getByteArrayExtra("rawData"));
            } else {
                Push.renewed(c, i.getStringExtra("registration_id"));
            }
        } catch (Exception e) {
            Log.w("MyPC", "Уведомление не показано: " + e);
        }
        if (isOrderedBroadcast()) setResultCode(-1);
    }
}
