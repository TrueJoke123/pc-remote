package kz.mypc.remote;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.ServiceConnection;
import android.content.SharedPreferences;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.os.Message;
import android.os.Messenger;
import android.util.Base64;

import org.json.JSONObject;

import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.SecureRandom;
import java.security.interfaces.ECPrivateKey;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.ECPoint;
import java.security.spec.ECPublicKeySpec;
import java.security.spec.PKCS8EncodedKeySpec;
import java.util.Arrays;

import javax.crypto.Cipher;
import javax.crypto.KeyAgreement;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * Уведомления от компьютера (Web Push), пока приложение закрыто.
 * Доставляют сервисы Google Play, как в Chrome: без проекта Firebase и без сторонних библиотек.
 * Текст зашифрован ключом этого телефона (RFC 8291), Google его не видит.
 */
final class Push {
    private static final String GMS = "com.google.android.gms";
    private static final String ENDPOINT = "https://fcm.googleapis.com/fcm/send/";
    private static final int WEB = Base64.URL_SAFE | Base64.NO_PADDING | Base64.NO_WRAP;

    interface Done {
        void result(String error); // null — получилось
    }

    private Push() {
    }

    static SharedPreferences store(Context c) {
        return c.getSharedPreferences("push", Context.MODE_PRIVATE);
    }

    /** Для страницы: адрес и ключи этого телефона, если уведомления включены. */
    static JSONObject state(Context c) {
        SharedPreferences s = store(c);
        JSONObject o = new JSONObject();
        try {
            o.put("allowed", c.getSystemService(NotificationManager.class).areNotificationsEnabled());
            if (s.contains("endpoint")) {
                o.put("endpoint", s.getString("endpoint", ""));
                o.put("p256dh", s.getString("pub", ""));
                o.put("auth", s.getString("auth", ""));
                o.put("vapid", s.getString("vapid", ""));
            }
        } catch (Exception ignored) {
        }
        return o;
    }

    static void subscribe(Context c, String vapid, Done done) {
        if (vapid == null || !vapid.matches("[A-Za-z0-9_-]{87}")) {
            done.result("неверный ключ компьютера");
            return;
        }
        unsubscribe(c);
        byte[] auth = new byte[16], id = new byte[9];
        new SecureRandom().nextBytes(auth);
        new SecureRandom().nextBytes(id);
        String channel = Base64.encodeToString(id, WEB);
        KeyPair pair;
        try {
            KeyPairGenerator g = KeyPairGenerator.getInstance("EC");
            g.initialize(new ECGenParameterSpec("secp256r1"));
            pair = g.generateKeyPair();
        } catch (Exception e) {
            done.result("телефон не создал ключ");
            return;
        }
        ask(c, request(channel, vapid, false), (data, error) -> {
            String token = data == null ? null : token(data.getString("registration_id"));
            if (token == null) {
                String why = data == null ? error : data.getString("error");
                done.result("SERVICE_NOT_AVAILABLE".equals(why) ? "нет связи с сервисами Google" : "сервисы Google ответили: " + why);
                return;
            }
            store(c).edit().putString("id", channel).putString("vapid", vapid)
                    .putString("endpoint", ENDPOINT + token)
                    .putString("auth", Base64.encodeToString(auth, WEB))
                    .putString("pub", Base64.encodeToString(raw((ECPublicKey) pair.getPublic()), WEB))
                    .putString("key", Base64.encodeToString(pair.getPrivate().getEncoded(), WEB)).apply();
            done.result(null);
        });
    }

    static void unsubscribe(Context c) {
        SharedPreferences s = store(c);
        String id = s.getString("id", null), vapid = s.getString("vapid", null);
        s.edit().clear().apply();
        if (id != null && vapid != null) ask(c, request(id, vapid, true), (data, error) -> { });
    }

    /** Google сам выдал новый адрес: запоминаем, страница передаст его компьютеру. */
    static void renewed(Context c, String registration) {
        String id = store(c).getString("id", null), token = token(registration);
        if (id == null || token == null || token.equals(c.getPackageName()) || !registration.contains(":" + id + ":")) return;
        store(c).edit().putString("endpoint", ENDPOINT + token).apply();
    }

    // «номер:канал:адрес»
    private static String token(String registration) {
        if (registration == null) return null;
        String[] p = registration.split(":", 3);
        return p.length == 3 && !p[2].isEmpty() ? p[2] : null;
    }

    private static Bundle request(String id, String vapid, boolean delete) {
        Bundle b = new Bundle();
        b.putString("scope", "GCM");
        for (String k : new String[]{"sender", "subscription", "X-subscription"}) b.putString(k, vapid);
        for (String k : new String[]{"subtype", "X-subtype"}) b.putString(k, "wp:" + id);
        b.putString("kid", (delete ? "2:" : "0:") + id);
        if (delete) b.putString("delete", "1");
        return b;
    }

    private interface Reply {
        void got(Bundle data, String error);
    }

    /** Один вопрос сервисам Google Play и один ответ (в главном потоке). */
    private static void ask(Context context, Bundle data, Reply reply) {
        Context c = context.getApplicationContext();
        Handler main = new Handler(Looper.getMainLooper());
        boolean[] over = {false};
        ServiceConnection[] link = {null};
        Reply once = (d, e) -> main.post(() -> {
            if (over[0]) return;
            over[0] = true;
            try {
                c.unbindService(link[0]);
            } catch (Exception ignored) {
            }
            reply.got(d, e);
        });
        Messenger back = new Messenger(new Handler(Looper.getMainLooper(), m -> {
            Bundle b = m.getData();
            once.got(b.getBundle("data"), "неизвестный ответ");
            return true;
        }));
        link[0] = new ServiceConnection() {
            @Override
            public void onServiceConnected(ComponentName name, IBinder binder) {
                Bundle b = new Bundle();
                b.putBoolean("oneWay", false);
                b.putString("pkg", c.getPackageName());
                b.putBundle("data", data);
                Message m = Message.obtain();
                m.what = 1;
                m.arg1 = 1;
                m.replyTo = back;
                m.setData(b);
                try {
                    new Messenger(binder).send(m);
                } catch (Exception e) {
                    once.got(null, "нет ответа");
                }
            }

            @Override
            public void onServiceDisconnected(ComponentName name) {
                once.got(null, "связь прервалась");
            }
        };
        boolean bound = false;
        try {
            bound = c.bindService(new Intent("com.google.android.c2dm.intent.REGISTER").setPackage(GMS), link[0], Context.BIND_AUTO_CREATE);
        } catch (SecurityException ignored) {
        }
        if (!bound) once.got(null, "на телефоне нет сервисов Google Play");
        main.postDelayed(() -> once.got(null, "нет ответа"), 20000);
    }

    // ------------------------------------------------------------------ расшифровка и показ

    static void show(Context c, String subtype, byte[] box) throws Exception {
        SharedPreferences s = store(c);
        String id = s.getString("id", null);
        if (id == null || box == null || !("wp:" + id).equals(subtype)) return;
        JSONObject m = new JSONObject(new String(open(s, box), StandardCharsets.UTF_8));

        NotificationManager n = c.getSystemService(NotificationManager.class);
        Notification.Builder b;
        if (Build.VERSION.SDK_INT >= 26) {
            NotificationChannel ch = new NotificationChannel("pc", "Предупреждения компьютера", NotificationManager.IMPORTANCE_HIGH);
            n.createNotificationChannel(ch);
            b = new Notification.Builder(c, "pc");
        } else {
            b = new Notification.Builder(c).setPriority(Notification.PRIORITY_HIGH).setDefaults(Notification.DEFAULT_ALL);
        }
        String text = m.optString("body"), pc = m.optString("pc");
        Intent open = new Intent(c, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        b.setSmallIcon(R.drawable.ic_note).setColor(0xFF22D3EE)
                .setContentTitle(m.optString("title", "Мой ПК")).setContentText(text)
                .setStyle(new Notification.BigTextStyle().bigText(text)).setAutoCancel(true)
                .setWhen(m.optLong("t", System.currentTimeMillis() / 1000) * 1000).setShowWhen(true)
                .setContentIntent(PendingIntent.getActivity(c, 0, open, PendingIntent.FLAG_IMMUTABLE));
        if (!pc.isEmpty()) b.setSubText(pc);
        n.notify(m.optString("tag", "pc"), 1, b.build());
    }

    private static byte[] open(SharedPreferences s, byte[] box) throws Exception {
        if (box.length < 16 + 5 + 65 + 17 || box[20] != 65) throw new IllegalArgumentException("не тот формат");
        byte[] salt = Arrays.copyOf(box, 16), from = Arrays.copyOfRange(box, 21, 86);
        byte[] pub = Base64.decode(s.getString("pub", ""), WEB), auth = Base64.decode(s.getString("auth", ""), WEB);
        KeyFactory f = KeyFactory.getInstance("EC");
        ECPrivateKey key = (ECPrivateKey) f.generatePrivate(new PKCS8EncodedKeySpec(Base64.decode(s.getString("key", ""), WEB)));
        ECPoint point = new ECPoint(new BigInteger(1, Arrays.copyOfRange(from, 1, 33)), new BigInteger(1, Arrays.copyOfRange(from, 33, 65)));
        KeyAgreement a = KeyAgreement.getInstance("ECDH");
        a.init(key);
        a.doPhase(f.generatePublic(new ECPublicKeySpec(point, key.getParams())), true);
        byte[] one = {1};
        byte[] ikm = mac(mac(auth, a.generateSecret()), "WebPush: info\0".getBytes(StandardCharsets.UTF_8), pub, from, one);
        byte[] prk = mac(salt, ikm);
        byte[] cek = mac(prk, "Content-Encoding: aes128gcm\0".getBytes(StandardCharsets.UTF_8), one);
        byte[] nonce = mac(prk, "Content-Encoding: nonce\0".getBytes(StandardCharsets.UTF_8), one);
        Cipher g = Cipher.getInstance("AES/GCM/NoPadding");
        g.init(Cipher.DECRYPT_MODE, new SecretKeySpec(Arrays.copyOf(cek, 16), "AES"), new GCMParameterSpec(128, Arrays.copyOf(nonce, 12)));
        byte[] text = g.doFinal(box, 86, box.length - 86);
        int end = text.length - 1;
        while (end > 0 && text[end] == 0) end--;     // в конце метка 2 и, возможно, нули
        return Arrays.copyOf(text, end);
    }

    private static byte[] mac(byte[] key, byte[]... parts) throws Exception {
        Mac m = Mac.getInstance("HmacSHA256");
        m.init(new SecretKeySpec(key, "HmacSHA256"));
        for (byte[] p : parts) m.update(p);
        return m.doFinal();
    }

    private static byte[] raw(ECPublicKey k) {
        byte[] out = new byte[65];
        out[0] = 4;
        put(k.getW().getAffineX(), out, 1);
        put(k.getW().getAffineY(), out, 33);
        return out;
    }

    private static void put(BigInteger v, byte[] out, int at) {
        byte[] b = v.toByteArray();
        int n = Math.min(32, b.length);
        System.arraycopy(b, b.length - n, out, at + 32 - n, n);
    }
}
