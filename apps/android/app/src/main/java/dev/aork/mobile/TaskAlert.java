package dev.aork.mobile;

/** Read only event metadata. Never carry the user's input or the Agent's text into a notification. */
final class TaskAlert {
    private static final String ID = "[A-Za-z0-9._-]{1,160}";
    final String key, title, session, target;

    private TaskAlert(String key, String title, String session, String target) {
        this.key = key;
        this.title = title;
        this.session = session;
        this.target = target;
    }

    static TaskAlert from(String type, String entity, String state, String session, String turn, String activity) {
        if (!session.matches(ID) || !entity.matches(ID)) return null;
        if ("pending".equals(state)) {
            if ("interactions.changed".equals(type))
                return new TaskAlert("approval:" + entity, "等待审批", session, "&interaction=" + entity);
            if ("interactions.inputChanged".equals(type))
                return new TaskAlert("input:" + entity, "等待回复", session, "&input=" + entity);
        }
        if ("sessions.turnChanged".equals(type)) {
            if ("completed".equals(state)) return completed(entity, session);
            if ("failed".equals(state)) return new TaskAlert("failed:" + entity, "任务失败", session, "");
        }
        if ("sessions.replyCompleted".equals(type) && turn.matches(ID) && activity.matches(ID))
            return completed(turn, session);
        if ("sessions.runChanged".equals(type) && "unknown".equals(state))
            return new TaskAlert("unknown:" + entity, "运行状态待确认", session, "");
        return null;
    }

    private static TaskAlert completed(String turn, String session) {
        return new TaskAlert("done:" + turn, "任务已完成", session, "");
    }

    String notificationSetting() {
        if (key.startsWith("done:")) return "taskComplete";
        if (key.startsWith("approval:") || key.startsWith("input:")) return "needsPermission";
        return "couldNotFinish";
    }

    String fragment(String workspace) {
        return "#" + (workspace != null && workspace.matches(ID) ? "workspace=" + workspace + "&" : "")
                + "session=" + session + target;
    }

    static boolean validFragment(String value) {
        return value.isEmpty() || value.matches("#(?:workspace=" + ID + "&)?session=" + ID
                + "(?:&(?:input|interaction)=" + ID + ")?");
    }
}
