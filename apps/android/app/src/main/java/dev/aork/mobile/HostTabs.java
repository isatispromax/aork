package dev.aork.mobile;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.function.Supplier;

/** Only workbenches opened by the user get a tab. A saved address by itself
 * never starts a connection. Badge numbers stay stable when a neighbour closes. */
final class HostTabs<T> {
    private final Map<String, T> open = new LinkedHashMap<>();
    private final Map<String, Integer> numbers = new LinkedHashMap<>();
    private String selected;
    private boolean options;

    List<T> all() { return new ArrayList<>(open.values()); }
    T get(Host host) { return open.get(host.key()); }
    int number(Host host) { return numbers.getOrDefault(host.key(), 0); }
    T visible() { return options ? null : open.get(selected); }
    T last() { return open.get(selected); }
    boolean options() { return options; }
    void showOptions(boolean show) { options = show; }
    void home() { selected = null; options = false; }

    T select(Host host, Supplier<T> create) {
        String key = host.key();
        if (!open.containsKey(key)) {
            int number = 1;
            while (numbers.containsValue(number)) number++;
            T tab = create.get();
            numbers.put(key, number);
            open.put(key, tab);
        }
        selected = key;
        options = false;
        return open.get(key);
    }

    // Reconnecting replaces only this page, in the same position.
    void replace(Host host, T tab) {
        if (!open.containsKey(host.key())) throw new IllegalStateException();
        open.put(host.key(), tab);
        selected = host.key();
        options = false;
    }

    T close(Host host) {
        String key = host.key();
        if (key.equals(selected)) {
            List<String> keys = new ArrayList<>(open.keySet());
            int at = keys.indexOf(key);
            selected = keys.size() == 1 ? null : keys.get(at > 0 ? at - 1 : 1);
        }
        numbers.remove(key);
        return open.remove(key);
    }
}
