package dev.aork.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.os.IBinder;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.IOException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.Map;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import okhttp3.HttpUrl;
import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;

/** Opt-in foreground subscription for one selected Host. The web UI maintains its own state. */
public final class NoticeService extends Service {
    static final String SHOW = "dev.aork.mobile.SHOW";
    private static final String STOP = "dev.aork.mobile.STOP";
    private static final String LIVE = "connection", TASK = "tasks";
    private static final int RUNNING = 1;
    private static volatile String current;
    private NotificationManager manager;
    private volatile Subscription subscription;

    static boolean active(Host host) { return host != null && host.key().equals(current); }

    @Override public IBinder onBind(Intent intent) { return null; }

    @Override public void onCreate() {
        super.onCreate();
        manager = getSystemService(NotificationManager.class);
        manager.createNotificationChannel(new NotificationChannel(LIVE, "后台连接", NotificationManager.IMPORTANCE_LOW));
        manager.createNotificationChannel(new NotificationChannel(TASK, "任务提醒", NotificationManager.IMPORTANCE_DEFAULT));
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        Host host = intent == null ? null : Host.find(this, intent.getStringExtra("host"));
        if (intent == null || STOP.equals(intent.getAction()) || host == null) {
            stopSelf();
            return START_NOT_STICKY;
        }
        if (subscription != null) subscription.close();
        current = host.key();
        startForeground(RUNNING, status(host, "正在连接"));
        Subscription next = new Subscription(host, startId);
        subscription = next;
        next.worker.execute(next::subscribe);
        return START_NOT_STICKY;
    }

    @Override public void onDestroy() {
        current = null;
        Subscription previous = subscription;
        subscription = null;
        if (previous != null) previous.close();
        stopForeground(STOP_FOREGROUND_REMOVE);
        super.onDestroy();
    }

    private Notification.Builder note(Host host, String channel, int id, String fragment) {
        Intent show = new Intent(this, MainActivity.class).setAction(SHOW)
                .setFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP)
                .putExtra("host", host.key()).putExtra("fragment", fragment);
        return new Notification.Builder(this, channel).setSmallIcon(R.drawable.notice)
                .setVisibility(Notification.VISIBILITY_PRIVATE)
                .setPublicVersion(new Notification.Builder(this, channel).setSmallIcon(R.drawable.notice)
                        .setContentTitle("Aork").setContentText("打开工作台查看").build())
                .setContentIntent(PendingIntent.getActivity(this, id, show,
                        PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT));
    }

    private Notification status(Host host, String state) {
        PendingIntent stop = PendingIntent.getService(this, 0,
                new Intent(this, NoticeService.class).setAction(STOP), PendingIntent.FLAG_IMMUTABLE);
        return note(host, LIVE, RUNNING, "").setOngoing(true).setOnlyAlertOnce(true).setShowWhen(false)
                .setContentTitle("Aork · " + state).setContentText(host.title())
                .addAction(new Notification.Action.Builder(null, "停止提醒", stop).build()).build();
    }

    /** One serial worker owns the cursor. Only completed event pages are acknowledged. */
    private final class Subscription extends WebSocketListener {
        private final ScheduledExecutorService worker = Executors.newSingleThreadScheduledExecutor();
        private final LinkedHashSet<String> seen = new LinkedHashSet<>();
        private final Map<String, String> workspaces = new HashMap<>();
        private final Host host;
        private final int startId;
        private volatile WebSocket socket;
        private volatile OkHttpClient client;
        private String stream, cursor, botGraph;
        private int backoff = 1;

        Subscription(Host host, int startId) {
            this.host = host;
            this.startId = startId;
        }

        private boolean running() { return subscription == this && !worker.isShutdown(); }

        void close() {
            worker.shutdownNow();
            WebSocket previous = socket;
            if (previous != null) previous.cancel();
            if (client != null && host.pin != null) client.dispatcher().cancelAll();
        }

        private JSONObject read(String path, String graph) throws IOException, JSONException {
            Request.Builder request = host.request(path);
            if (graph != null) request.header("X-Aork-Graph", graph);
            try (Response response = client.newCall(request.build()).execute()) {
                if (response.code() == 401 || response.code() == 403) stopSelf(startId);
                if (!response.isSuccessful() || response.body() == null ||
                        response.body().source().request(2 * 1024 * 1024L)) throw new IOException();
                return new JSONObject(response.body().string());
            }
        }

        void subscribe() {
            if (!running()) return;
            try {
                if (client == null) {
                    OkHttpClient upstream = host.pin == null ? Host.PUBLIC : new LanTls(host.origin, host.pin,
                            LanSession.get(NoticeService.this, host.origin, host.pin)).client;
                    client = upstream.newBuilder().pingInterval(30, TimeUnit.SECONDS).build();
                    if (!running()) return;
                }
                JSONObject boot = read("/api/bootstrap", null);
                if (!"authenticated".equals(boot.getJSONObject("access").optString("state"))) {
                    stopSelf(startId);
                    return;
                }
                String graph = boot.getString("pluginGraphHash");
                botGraph = null;
                JSONArray plugins = boot.optJSONArray("plugins");
                if (plugins != null) {
                    for (int i = 0; i < plugins.length(); i++) {
                        if ("bots".equals(plugins.getJSONObject(i).optString("id"))) botGraph = graph;
                    }
                }
                if (cursor == null) {
                    JSONObject state = read("/api/snapshots/sessions.overview", graph);
                    stream = state.getString("streamId");
                    cursor = state.getString("cursor");
                    index(state.getJSONObject("snapshot"));
                }
                HttpUrl url = HttpUrl.get(host.origin).newBuilder().encodedPath("/api/events")
                        .addQueryParameter("cursor", cursor).addQueryParameter("streamId", stream)
                        .addQueryParameter("graph", graph).build();
                if (!running()) return;
                socket = client.newWebSocket(host.request("/api/events").url(url).build(), this);
                if (!running()) socket.cancel();
            } catch (IOException | JSONException | RuntimeException error) { reconnect(); }
        }

        private void index(JSONObject overview) throws JSONException {
            JSONArray sessions = overview.getJSONArray("sessions");
            for (int i = 0; i < sessions.length(); i++) {
                JSONObject session = sessions.getJSONObject(i).getJSONObject("session");
                workspaces.put(session.getString("id"), session.optString("workspaceId", ""));
            }
        }

        private void reconnect() {
            WebSocket old = socket;
            socket = null;
            if (old != null) old.cancel();
            if (!running()) return;
            manager.notify(RUNNING, status(host, "等待重连"));
            try {
                worker.schedule(this::subscribe, backoff, TimeUnit.SECONDS);
                backoff = Math.min(30, backoff * 2);
            } catch (java.util.concurrent.RejectedExecutionException ignored) { /* Stopped by user. */ }
        }

        private void enqueue(WebSocket ws, Runnable action) {
            if (!running()) return;
            try { worker.execute(() -> { if (running() && socket == ws) action.run(); }); }
            catch (java.util.concurrent.RejectedExecutionException ignored) { /* Stopped by user. */ }
        }

        @Override public void onMessage(WebSocket ws, String text) {
            enqueue(ws, () -> {
                try {
                    if (text.length() > 300 * 1024) throw new JSONException("Invalid event size");
                    JSONObject frame = new JSONObject(text);
                    switch (frame.getString("kind")) {
                        case "ready":
                            backoff = 1;
                            manager.notify(RUNNING, status(host, "后台提醒已开启"));
                            break;
                        case "events":
                            JSONArray events = frame.getJSONArray("events");
                            ArrayList<TaskAlert> alerts = new ArrayList<>();
                            for (int i = 0; i < events.length(); i++) {
                                JSONObject event = events.getJSONObject(i);
                                JSONObject payload = event.optJSONObject("payload");
                                if (payload == null) continue;
                                TaskAlert alert = TaskAlert.from(event.optString("type"), event.optString("entityId"),
                                        payload.optString("state"), payload.optString("sessionId"),
                                        payload.optString("turnId"), payload.optString("activityId"));
                                if (alert != null && seen.add(alert.key)) alerts.add(alert);
                                if (seen.size() > 512) seen.remove(seen.iterator().next());
                            }
                            cursor = frame.getString("cursor");
                            ws.send(new JSONObject().put("kind", "ack").put("cursor", cursor).toString());
                            Map<String, JSONObject> policies = new HashMap<>();
                            for (TaskAlert item : alerts) {
                                if (running() && allowed(item, policies)) announce(item);
                            }
                            break;
                        case "access":
                            stopSelf(startId);
                            break;
                        case "reload":
                        case "resync":
                            cursor = null;
                            reconnect();
                            break;
                    }
                } catch (JSONException | RuntimeException invalid) {
                    cursor = null;
                    reconnect();
                }
            });
        }

        private boolean allowed(TaskAlert item, Map<String, JSONObject> policies) {
            if (botGraph == null) return true;
            if (!policies.containsKey(item.session)) {
                JSONObject policy = null;
                try {
                    // TaskAlert accepts only URL-safe session IDs. Reuse a read just for this event page.
                    policy = read("/api/snapshots/bots.notificationPolicy?sessionId=" + item.session, botGraph)
                            .getJSONObject("snapshot").optJSONObject("notifications");
                } catch (IOException | JSONException ignored) { /* Older hosts lack the optional policy. */ }
                policies.put(item.session, policy);
            }
            JSONObject policy = policies.get(item.session);
            return policy == null || (!policy.optBoolean("muted") && policy.optBoolean(item.notificationSetting(), true));
        }

        private void announce(TaskAlert item) {
            if (!workspaces.containsKey(item.session)) {
                try { index(read("/api/queries/sessions.overview", null)); }
                catch (IOException | JSONException ignored) { /* Still show the task notification. */ }
            }
            if (!running()) return;
            int id = (host.key() + item.key).hashCode() | 0x40000000;
            manager.notify(id, note(host, TASK, id, item.fragment(workspaces.get(item.session)))
                    .setAutoCancel(true).setContentTitle(item.title).setContentText(host.title()).build());
        }

        @Override public void onFailure(WebSocket ws, Throwable failure, Response response) {
            enqueue(ws, this::reconnect);
        }

        @Override public void onClosing(WebSocket ws, int code, String reason) {
            enqueue(ws, this::reconnect);
        }
    }
}
