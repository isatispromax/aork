package dev.aork.mobile;

import android.app.AlertDialog;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import java.text.DateFormat;
import java.util.Date;
import java.util.List;
import java.util.Map;

/** Host selection belongs to the shell. The workbench itself is always served by the Host. */
final class ShellUi {
    static final int PAPER = 0xfff5f7fa;
    static final int INK = 0xff101a30;
    static final int MUTED = 0xff57657b;
    static final int TEAL = 0xff096975;
    private final MainActivity owner;

    ShellUi(MainActivity owner) { this.owner = owner; }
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
        button.setTextSize(16);
        button.setTextColor(primary ? Color.WHITE : TEAL);
        button.setBackground(surface(primary ? TEAL : 0xffe6eef1, 15));
        button.setOnClickListener(action);
        button.setMinHeight(dp(54));
        return button;
    }

    View home() {
        ScrollView scroll = new ScrollView(owner);
        LinearLayout content = layout(LinearLayout.VERTICAL);
        content.setPadding(dp(24), dp(36), dp(24), dp(24));
        scroll.addView(content, -1, -2);
        LinearLayout brand = layout(LinearLayout.HORIZONTAL);
        brand.setGravity(Gravity.CENTER_VERTICAL);
        ImageView logo = new ImageView(owner);
        logo.setImageResource(R.drawable.aork);
        brand.addView(logo, dp(36), dp(36));
        TextView name = text("Aork", 22, INK, true);
        name.setPadding(dp(10), 0, 0, 0);
        brand.addView(name);
        content.addView(brand);
        Map<String, Long> history = Host.history(owner);
        List<Host> hosts = Host.recent(history);
        if (!hosts.isEmpty()) {
            section(content, "已连接的工作台", 22);
            connections(content, hosts, history, null, null);
        }
        section(content, hosts.isEmpty() ? "连接工作台" : "添加工作台", hosts.isEmpty() ? 28 : 19);
        TextView help = text("在电脑上开启手机接入，扫描配对二维码，然后在电脑上确认。", 15, MUTED, false);
        help.setPadding(0, 0, 0, dp(18));
        content.addView(help);
        Button scan = action("扫描二维码", true, v -> owner.scan());
        scan.setCompoundDrawablesRelativeWithIntrinsicBounds(R.drawable.scan, 0, 0, 0);
        scan.setPaddingRelative(dp(17), 0, dp(39), 0);
        content.addView(scan, -1, -2);
        content.addView(action("粘贴配对链接", false, v -> owner.paste()), spaced(10));
        if (hosts.isEmpty()) {
            section(content, "已连接的工作台", 18);
            content.addView(text("暂时没有记录。配对成功后，可在这里一键重连。", 14, MUTED, false));
        }
        return scroll;
    }

    LinearLayout.LayoutParams spaced(int top) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(-1, -2);
        params.topMargin = dp(top);
        return params;
    }

    private void section(LinearLayout content, String label, int size) {
        TextView heading = text(label, size, INK, true);
        heading.setPadding(0, dp(25), 0, dp(9));
        heading.setAccessibilityHeading(true);
        content.addView(heading);
    }

    // Use the existing successful-connection timestamps. Rendering the list
    // must not contact a Host, load a credential or spend an invitation.
    private void connections(LinearLayout content, List<Host> hosts, Map<String, Long> history,
                             Host current, AlertDialog picker) {
        DateFormat time = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT);
        for (Host host : hosts) {
            boolean selected = current != null && current.key().equals(host.key());
            LinearLayout card = layout(LinearLayout.VERTICAL);
            card.setBackground(surface(selected ? 0xffe6f4f3 : Color.WHITE, 16));
            card.setPadding(dp(13), dp(6), dp(10), dp(12));
            LinearLayout top = layout(LinearLayout.HORIZONTAL);
            top.setGravity(Gravity.CENTER_VERTICAL);
            ImageView computer = new ImageView(owner);
            computer.setImageResource(R.drawable.switch_host);
            top.addView(computer, dp(21), dp(21));
            String recordTitle = host.recordTitle(hosts);
            TextView address = text(recordTitle, 16, INK, true);
            address.setPadding(dp(8), dp(8), 0, dp(8));
            address.setMinHeight(dp(48));
            address.setGravity(Gravity.CENTER_VERTICAL);
            top.addView(address, new LinearLayout.LayoutParams(0, -2, 1));
            if (picker == null) top.addView(icon(R.drawable.more, "移除 " + recordTitle, v -> owner.forget(host)));
            card.addView(top, -1, -2);
            String kind = host.pin == null ? "HTTPS" : "局域网";
            long last = history.get(host.key());
            String detail = last == Host.UNKNOWN_TIME ? "已保存" : "上次连接 " + time.format(new Date(last));
            card.addView(text(kind + "  ·  " + (selected ? "当前使用" : detail),
                    12, selected ? TEAL : MUTED, false));
            View.OnClickListener choose = v -> {
                if (picker != null) picker.dismiss();
                if (current == null) owner.open(host, "");
                else owner.switchHost(host);
            };
            Button reconnect = action("重新连接", !selected, choose);
            reconnect.setMinHeight(dp(48));
            reconnect.setContentDescription("重新连接 " + recordTitle);
            card.addView(reconnect, spaced(10));
            card.setOnClickListener(choose);
            content.addView(card, spaced(8));
        }
    }

    private void showConnections(Host current) {
        Map<String, Long> history = Host.history(owner);
        List<Host> hosts = Host.recent(history);
        ScrollView scroll = new ScrollView(owner);
        LinearLayout content = layout(LinearLayout.VERTICAL);
        content.setPadding(dp(12), dp(6), dp(12), dp(12));
        scroll.addView(content, -1, -2);
        AlertDialog picker = new AlertDialog.Builder(owner)
                .setTitle("已连接的工作台").setView(scroll)
                .setNegativeButton("关闭", null)
                .setPositiveButton("管理工作台", (d, i) -> owner.returnToHosts()).create();
        if (hosts.isEmpty()) content.addView(text("配对成功后会在这里显示工作台。", 14, MUTED, false));
        connections(content, hosts, history, current, picker);
        picker.show();
    }

    LinearLayout bar(Host host, ImageButton notice) {
        LinearLayout bar = layout(LinearLayout.HORIZONTAL);
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setBackgroundColor(PAPER);
        bar.addView(icon(R.drawable.back, "切换工作台", v -> owner.returnToHosts()));
        TextView title = text(host.title(), 14, INK, true);
        title.setSingleLine(true);
        title.setEllipsize(TextUtils.TruncateAt.MIDDLE);
        title.setMinHeight(dp(48));
        title.setGravity(Gravity.CENTER_VERTICAL);
        title.setContentDescription("已连接的工作台，当前地址 " + host.title());
        title.setCompoundDrawablesRelativeWithIntrinsicBounds(0, 0, R.drawable.host_list, 0);
        title.setCompoundDrawablePadding(dp(5));
        title.setOnClickListener(v -> showConnections(host));
        bar.addView(title, new LinearLayout.LayoutParams(0, -2, 1));
        bar.addView(notice);
        return bar;
    }
}
