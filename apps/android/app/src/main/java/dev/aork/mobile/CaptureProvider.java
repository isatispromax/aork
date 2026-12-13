package dev.aork.mobile;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.util.UUID;

/** A single-use URI grant lets the camera write only the requested private attachment. */
public final class CaptureProvider extends ContentProvider {
    static Uri create(Context context) throws IOException {
        File directory = new File(context.getCacheDir(), "aork-camera");
        if (!directory.isDirectory() && !directory.mkdirs()) throw new IOException();
        File[] files = directory.listFiles();
        if (files != null) for (File file : files)
            if (file.lastModified() < System.currentTimeMillis() - 86400000L) file.delete();
        File file = new File(directory, UUID.randomUUID() + ".jpg");
        if (!file.createNewFile()) throw new IOException();
        return Uri.parse("content://" + context.getPackageName() + ".photos/" + file.getName());
    }

    private File image(Uri uri) {
        String name = uri.getLastPathSegment();
        if (name == null || !name.matches("[a-f0-9-]{36}\\.jpg") || uri.getPathSegments().size() != 1)
            throw new IllegalArgumentException();
        return new File(new File(getContext().getCacheDir(), "aork-camera"), name);
    }

    @Override public boolean onCreate() { return true; }
    @Override public String getType(Uri uri) { return "image/jpeg"; }
    @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        File file = image(uri);
        if (!file.isFile()) throw new FileNotFoundException();
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.parseMode(mode));
    }
    @Override public Cursor query(Uri uri, String[] projection, String sel, String[] args, String order) {
        File file = image(uri);
        String[] columns = projection != null ? projection : new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
        MatrixCursor cursor = new MatrixCursor(columns);
        MatrixCursor.RowBuilder row = cursor.newRow();
        for (String column : columns) {
            if (OpenableColumns.DISPLAY_NAME.equals(column)) row.add(file.getName());
            else if (OpenableColumns.SIZE.equals(column)) row.add(file.length());
            else row.add(null);
        }
        return cursor;
    }

    @Override public Uri insert(Uri uri, ContentValues v) { throw new UnsupportedOperationException(); }
    @Override public int delete(Uri uri, String s, String[] a) { throw new UnsupportedOperationException(); }
    @Override public int update(Uri uri, ContentValues v, String s, String[] a) { throw new UnsupportedOperationException(); }
}
