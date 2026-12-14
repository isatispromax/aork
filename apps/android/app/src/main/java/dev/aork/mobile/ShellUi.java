package dev.aork.mobile;

import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.text.TextUtils;
import android.text.format.DateUtils;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.PopupMenu;
import android.widget.ScrollView;
import android.widget.TextView;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;

/** Host selection belongs to the shell. The workbench itself is always served by the Host. */
final class ShellUi {
    static final int PAPER = 0xfff5f7fa;
    static final int INK = 0xff101a30;
    static final int MUTED = 0xff57657b;
    static final int TEAL = 0xff096975;
    private final MainActivity owner;
    private final String appVersion;

    ShellUi(MainActivity owner) {
        this.owner = owner;
        appVersion = installedVersion(owner);
    }

    @SuppressWarnings("deprecation") // The integer flags overload also supports Android 10–12.
    private static String installedVersion(MainActivity owner) {
        try {
            PackageInfo info = owner.getPackageManager().getPackageInfo(owner.getPackageName(), 0);
            return versionLabel(info.versionName, info.getLongVersionCode());
        } catch (PackageManager.NameNotFoundException ex) {
            return "Aork 安卓版 · 版本未知";
        }
    }

    static String versionLabel(String name, long build) {
        if (name == null || name.trim().isEmpty()) return "Aork 安卓版 · 构建 " + build;
        return "Aork 安卓版 " + name.trim() + "（构建 " + build + "）";
    }

    int dp(int px) { return Math.round(owner.getResources().getDisplayMetrics().density * px); }

    LinearLayout layout(int axis) {
        LinearLayout group = new LinearLayout(owner);
        group.setOrientation(axis);
        return group;
    }

    private RippleDrawable surface(int fill, int radius) {
        GradientDrawable box = new GradientDrawable();
        box.setColor(fill);
        box.setCornerRadius(dp(radius));
        return new RippleDrawable(ColorStateList.valueOf(0x220a6975), box, null);
    }

    TextView text(String value, int size, int color, boolean bold) {
        TextView label = new TextView(owner);
        label.setText(value);
        label.setTextColor(color);
        label.setTextSize(size);
        label.setLineSpacing(0, 1.15f);
        if (bold) label.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
        return label;
    }

    ImageButton icon(int drawable, String title, View.OnClickListener action) {
        ImageButton button = new ImageButton(owner);
        button.setImageResource(drawable);
        button.setPadding(0, 0, 0, 0);
        button.setContentDescription(title);
        button.setTooltipText(title);
        button.setBackground(surface(Color.TRANSPARENT, 18));
        button.setOnClickListener(action);
        button.setLayoutParams(new LinearLayout.LayoutParams(dp(48), dp(48)));
        return button;
    }

    Button action(String title, boolean primary, View.OnClickListener action) {
        Button button = new Button(owner);
        button.setAllCaps(false);
        button.setText(title);
        button.setTextSize(15);
        button.setTextColor(primary ? Color.WHITE : TEAL);
        button.setBackground(surface(primary ? TEAL : 0xffe6eef1, 15));
        button.setOnClickListener(action);
        button.setMinHeight(dp(54));
        return button;
    }

    private static final int MINT = 0xffd9f3f0;
    private static final int[] ACCENTS = { TEAL, 0xff4659ab, 0xff9a5634, 0xff735197, 0xff336f9b };
    private static final int[] SOFT = { MINT, 0xffe6ebff, 0xffffeadc, 0xfff0e5fc, 0xffe1f1ff };

    LinearLayout.LayoutParams spaced(int top) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        params.topMargin = dp(top);
        return params;
    }

    private LinearLayout row() {
        LinearLayout result = layout(LinearLayout.HORIZONTAL);
        result.setGravity(Gravity.CENTER_VERTICAL);
        return result;
    }

    private LinearLayout.LayoutParams flex() {
        return new LinearLayout.LayoutParams(0, -2, 1);
    }

    private ImageView image(int drawable, int tint) {
        ImageView view = new ImageView(owner);
        view.setImageResource(drawable);
        if (tint != 0) view.setColorFilter(tint);
        view.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
        view.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        return view;
    }

    private ScrollView sheet(LinearLayout content) {
        ScrollView scroll = new ScrollView(owner);
        scroll.setFillViewport(true);
        scroll.setVerticalScrollBarEnabled(false);
        content.setPadding(dp(16), dp(14), dp(16), dp(24));
        scroll.addView(content, -1, -2);
        return scroll;
    }

    private TextView heading(String label) {
        TextView title = text(label, 22, INK, true);
        title.setAccessibilityHeading(true);
        return title;
    }

    private void section(LinearLayout parent, String label) {
        TextView title = text(label, 14, MUTED, true);
        title.setPadding(dp(3), dp(20), 0, dp(1));
        title.setAccessibilityHeading(true);
        parent.addView(title);
    }

    private void pairingActions(LinearLayout row) {
        ImageButton scan = icon(R.drawable.scan, "扫描二维码", v -> owner.scan());
        scan.setBackground(surface(TEAL, 16));
        ImageButton paste = icon(R.drawable.nav_link, "粘贴配对链接", v -> owner.paste());
        paste.setColorFilter(TEAL);
        paste.setBackground(surface(MINT, 16));
        row.addView(scan);
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(dp(48), dp(48));
        params.leftMargin = dp(10);
        row.addView(paste, params);
        ImageButton deploy = icon(R.drawable.nav_ssh, "通过 SSH 部署工作台", v -> owner.deploy(null));
        deploy.setColorFilter(TEAL);
        deploy.setBackground(surface(MINT, 16));
        row.addView(deploy, new LinearLayout.LayoutParams(params));
    }

    ScrollView home() {
        LinearLayout content = layout(LinearLayout.VERTICAL);
        ScrollView scroll = sheet(content);
        Map<String, Long> history = Host.history(owner);
        List<Host> records = Host.recent(history);
        List<WorkbenchTab> opened = owner.tabs.all();
        for (WorkbenchTab tab : opened) {
            if (!history.containsKey(tab.host.key())) records.add(tab.host);
        }

        LinearLayout header = row();
        header.addView(image(R.drawable.aork, 0), dp(32), dp(32));
        TextView title = heading("Aork");
        title.setPadding(dp(9), 0, 0, 0);
        header.addView(title, flex());
        header.setMinimumHeight(dp(48));
        content.addView(header, -1, -2);
        if (records.isEmpty()) {
            LinearLayout empty = layout(LinearLayout.VERTICAL);
            empty.setGravity(Gravity.CENTER);
            empty.setPadding(dp(8), dp(26), dp(8), dp(52));
            empty.addView(image(R.drawable.connect_illustration, 0), dp(200), dp(126));
            TextView lead = heading("连接工作台");
            lead.setPadding(0, dp(18), 0, dp(8));
            empty.addView(lead);
            TextView caption = text("扫码或粘贴「手机接入」的配对链接\n也可以通过 SSH 部署工作台", 14, MUTED, false);
            caption.setGravity(Gravity.CENTER);
            empty.addView(caption);
            LinearLayout actions = row();
            actions.setGravity(Gravity.CENTER);
            pairingActions(actions);
            empty.addView(actions, spaced(22));
            content.addView(empty, new LinearLayout.LayoutParams(-1, -2, 1));
            return scroll;
        }
        pairingActions(header);
        if (!opened.isEmpty()) {
            section(content, "已打开");
            for (WorkbenchTab tab : opened)
                content.addView(hostCard(tab.host, records, tab, null), spaced(9));
        }
        boolean headingAdded = false;
        for (Host host : records) {
            if (owner.tabs.get(host) != null) continue;
            if (!headingAdded) section(content, "已连接的工作台");
            headingAdded = true;
            content.addView(hostCard(host, records, null, history.get(host.key())), spaced(9));
        }
        return scroll;
    }

    private LinearLayout card() {
        LinearLayout card = row();
        card.setBackground(surface(Color.WHITE, 18));
        card.setPadding(dp(12), dp(10), dp(4), dp(10));
        card.setMinimumHeight(dp(76));
        return card;
    }

    private View hostCard(Host host, List<Host> records, WorkbenchTab tab, Long last) {
        String title = host.recordTitle(records);
        LinearLayout card = card();
        int number = owner.tabs.number(host);
        card.addView(glyph(number == 0 ? R.drawable.nav_hosts : R.drawable.nav_workbench,
                number, true), dp(40), dp(40));
        String type = host.pin == null ? "HTTPS" : "HTTPS（固定证书）";
        String status;
        if (tab != null) {
            status = tab.failed ? "需处理" : tab.authenticated ? "已打开" : tab.pairing ? "配对中" : "连接中";
        } else {
            status = last == null || last == Host.UNKNOWN_TIME ? "已保存" :
                    DateUtils.getRelativeTimeSpanString(last, System.currentTimeMillis(), DateUtils.MINUTE_IN_MILLIS).toString();
        }
        card.addView(description(title, type + " · " + status, tab != null && tab.failed ? 0xffb53828 : MUTED), flex());
        card.setTooltipText(title);
        card.setOnClickListener(v -> owner.open(host));
        if (tab == null) {
            ImageButton connect = icon(R.drawable.nav_reconnect, "重新连接 " + title, v -> owner.open(host));
            connect.setColorFilter(TEAL);
            card.addView(connect);
        }
        card.addView(icon(R.drawable.more, "管理 " + title, v -> menu(v, host, tab)));
        return card;
    }

    private LinearLayout description(String title, String detail, int color) {
        LinearLayout body = layout(LinearLayout.VERTICAL);
        body.setPadding(dp(10), 0, 0, 0);
        TextView name = text(title, 15, INK, true);
        name.setMaxLines(2);
        name.setEllipsize(TextUtils.TruncateAt.END);
        name.setTooltipText(title);
        body.addView(name);
        TextView note = text(detail, 12, color, false);
        note.setPadding(0, dp(3), 0, 0);
        body.addView(note);
        return body;
    }

    private void menu(View anchor, Host host, WorkbenchTab tab) {
        PopupMenu popup = new PopupMenu(owner, anchor);
        popup.getMenu().add(host.title()).setEnabled(false);
        if (tab != null) {
            if (!tab.failed)
                popup.getMenu().add("全屏显示").setOnMenuItemClickListener(i -> { owner.expand(tab); return true; });
            if (tab.authenticated || NoticeService.active(host))
                popup.getMenu().add(NoticeService.active(host) ? "关闭提醒" : "开启提醒")
                        .setOnMenuItemClickListener(i -> { owner.notifications(host); return true; });
            if (Host.find(owner, host.key()) != null)
                popup.getMenu().add("重新连接").setOnMenuItemClickListener(i -> { owner.confirmClose(tab, true); return true; });
            popup.getMenu().add("关闭工作台").setOnMenuItemClickListener(i -> { owner.confirmClose(tab, false); return true; });
        } else {
            popup.getMenu().add("重新连接").setOnMenuItemClickListener(i -> { owner.open(host); return true; });
        }
        if (host.pin != null && (tab == null || tab.failed || tab.authenticated))
            popup.getMenu().add("SSH 配置").setOnMenuItemClickListener(i -> { owner.deploy(host); return true; });
        if (Host.find(owner, host.key()) != null)
            popup.getMenu().add("从手机移除").setOnMenuItemClickListener(i -> { owner.forget(host); return true; });
        popup.show();
    }

    ScrollView options() {
        LinearLayout content = layout(LinearLayout.VERTICAL);
        ScrollView scroll = sheet(content);
        TextView title = heading("应用选项");
        title.setMinHeight(dp(48));
        title.setGravity(Gravity.CENTER_VERTICAL);
        content.addView(title, -1, -2);
        TextView version = text(appVersion, 13, MUTED, false);
        version.setTextIsSelectable(true);
        content.addView(version, -1, -2);
        LinearLayout deploy = card();
        deploy.addView(image(R.drawable.nav_ssh, TEAL), dp(40), dp(40));
        deploy.addView(description("通过 SSH 部署工作台", "连接 Linux 服务器并为本机授权", MUTED), flex());
        deploy.setOnClickListener(v -> owner.deploy(null));
        content.addView(deploy, spaced(9));
        List<Host> hosts = new ArrayList<>();
        for (WorkbenchTab tab : owner.tabs.all()) hosts.add(tab.host);
        for (Host host : Host.recent(Host.history(owner))) {
            if (NoticeService.active(host) && owner.tabs.get(host) == null) hosts.add(host);
        }
        if (!hosts.isEmpty()) {
            section(content, "工作台");
            for (Host host : hosts) {
                WorkbenchTab tab = owner.tabs.get(host);
                boolean enabled = NoticeService.active(host);
                LinearLayout item = card();
                item.addView(description(host.recordTitle(hosts), enabled ? "后台提醒已开启" : "后台提醒未开启",
                        enabled ? TEAL : MUTED), flex());
                if (tab != null && !tab.failed)
                    item.addView(icon(R.drawable.nav_expand, "全屏显示 " + host.title(), v -> owner.expand(tab)));
                ImageButton bell = icon(R.drawable.nav_alerts, (enabled ? "关闭提醒 " : "开启提醒 ") + host.title(),
                        v -> owner.notifications(host));
                bell.setSelected(enabled);
                bell.setColorFilter(enabled ? TEAL : MUTED);
                if (enabled) bell.setBackground(surface(MINT, 18));
                item.addView(bell);
                content.addView(item, spaced(9));
            }
        }
        section(content, "系统设置");
        LinearLayout actions = card();
        actions.setGravity(Gravity.CENTER);
        actions.addView(icon(R.drawable.nav_alerts, "系统通知设置", v -> owner.systemSettings(true)), new LinearLayout.LayoutParams(0, dp(48), 1));
        View divider = new View(owner);
        divider.setBackgroundColor(0xffe2e8ee);
        actions.addView(divider, dp(1), dp(24));
        actions.addView(icon(R.drawable.nav_settings, "应用信息与权限", v -> owner.systemSettings(false)), new LinearLayout.LayoutParams(0, dp(48), 1));
        content.addView(actions, spaced(9));
        TextView help = text("长按图标查看说明。再次点按当前工作台图标，可重连或关闭该页面。", 13, MUTED, false);
        help.setPadding(dp(4), dp(18), dp(4), 0);
        content.addView(help, -1, -2);
        return scroll;
    }

    private View glyph(int drawable, int number, boolean selected) {
        FrameLayout symbol = new FrameLayout(owner);
        int color = number == 0 ? 0 : (number - 1) % ACCENTS.length;
        if (selected) symbol.setBackground(surface(SOFT[color], 15));
        ImageView graphic = image(drawable, selected ? ACCENTS[color] : MUTED);
        symbol.addView(graphic, new FrameLayout.LayoutParams(dp(24), dp(24), Gravity.CENTER));
        if (number > 0) {
            TextView badge = text(String.valueOf(number), 10, Color.WHITE, true);
            badge.setIncludeFontPadding(false);
            badge.setGravity(Gravity.CENTER);
            badge.setMinWidth(dp(16));
            badge.setMinHeight(dp(16));
            badge.setPadding(dp(3), 0, dp(3), 0);
            badge.setBackground(surface(ACCENTS[color], 9));
            badge.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            symbol.addView(badge, new FrameLayout.LayoutParams(-2, -2, Gravity.END | Gravity.TOP));
        }
        return symbol;
    }

    private View tabButton(int icon, int number, String title, boolean selected, View.OnClickListener click) {
        FrameLayout button = new FrameLayout(owner);
        button.setMinimumWidth(dp(52));
        button.setMinimumHeight(dp(54));
        button.setBackground(surface(Color.TRANSPARENT, 18));
        button.setContentDescription(title);
        button.setTooltipText(title);
        button.setSelected(selected);
        button.setFocusable(true);
        button.setOnClickListener(click);
        button.addView(glyph(icon, number, selected), new FrameLayout.LayoutParams(dp(46), dp(38), Gravity.CENTER));
        return button;
    }

    /** The ends stay reachable as sessions overflow the middle strip. */
    View navigation() {
        LinearLayout outer = layout(LinearLayout.VERTICAL);
        outer.setBackgroundColor(Color.WHITE);
        View divider = new View(owner);
        divider.setBackgroundColor(0xffe3e8ee);
        outer.addView(divider, -1, dp(1));
        LinearLayout strip = row();
        strip.setPadding(dp(4), 0, dp(4), 0);
        outer.addView(strip, -1, -2);
        List<WorkbenchTab> tabs = owner.tabs.all();
        WorkbenchTab visible = owner.tabs.visible();
        boolean options = owner.tabs.options();
        View home = tabButton(R.drawable.nav_hosts, 0, "工作台列表", !options && visible == null, v -> owner.home());
        View settings = tabButton(R.drawable.nav_settings, 0, "应用选项", options, v -> owner.options());
        strip.addView(home, tabs.isEmpty() ? flex() : new LinearLayout.LayoutParams(dp(56), -2));
        if (!tabs.isEmpty()) {
            HorizontalScrollView scroll = new HorizontalScrollView(owner);
            scroll.setHorizontalScrollBarEnabled(false);
            scroll.setFillViewport(true);
            LinearLayout items = row();
            items.setGravity(Gravity.CENTER);
            scroll.addView(items, -2, -2);
            strip.addView(scroll, flex());
            for (WorkbenchTab tab : tabs) {
                boolean selected = visible == tab;
                int number = owner.tabs.number(tab.host);
                String label = "工作台 " + number + "，" + tab.host.title();
                View button = tabButton(R.drawable.nav_workbench, number, label, selected, v -> {
                    if (selected) menu(v, tab.host, tab);
                    else owner.open(tab.host);
                });
                items.addView(button, new LinearLayout.LayoutParams(dp(54), -2, 1));
                if (selected) button.addOnLayoutChangeListener((v, l, t, r, b, oldL, oldT, oldR, oldB) ->
                        scroll.post(() -> scroll.scrollTo((l + r - scroll.getWidth()) / 2, 0)));
            }
        }
        strip.addView(settings, tabs.isEmpty() ? flex() : new LinearLayout.LayoutParams(dp(56), -2));
        return outer;
    }
}
