package com.roadbump.app;

import android.content.Context;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

/**
 * Java port of the 4-class MLP trained by ml/train_classifier.py.
 * Reads the same public/models/hazardModel.json the web app uses.
 * extractFeatures() must stay identical to the Python and JS versions;
 * load() refuses a model whose selfTest fixture doesn't reproduce.
 */
public class HazardModel {
    public final String[] classes;
    private final double[] mean, std, b1, b2;
    private final double[][] w1, w2;
    public final int windowSize;
    public final String dataSource;

    private HazardModel(JSONObject m) throws Exception {
        JSONArray c = m.getJSONArray("classes");
        classes = new String[c.length()];
        for (int i = 0; i < c.length(); i++) classes[i] = c.getString(i);
        mean = vec(m.getJSONArray("featureMean"));
        std = vec(m.getJSONArray("featureStd"));
        w1 = mat(m.getJSONArray("W1"));
        b1 = vec(m.getJSONArray("b1"));
        w2 = mat(m.getJSONArray("W2"));
        b2 = vec(m.getJSONArray("b2"));
        windowSize = m.getInt("windowSize");
        dataSource = m.optString("dataSource", "unknown");
    }

    public static HazardModel load(Context ctx) throws Exception {
        String text;
        try (InputStream in = ctx.getAssets().open("public/models/hazardModel.json")) {
            ByteArrayOutputStream out = new ByteArrayOutputStream();
            byte[] buf = new byte[8192];
            int r;
            while ((r = in.read(buf)) > 0) out.write(buf, 0, r);
            text = out.toString(StandardCharsets.UTF_8.name());
        }
        return parse(text);
    }

    static HazardModel parse(String text) throws Exception {
        JSONObject json = new JSONObject(text);
        HazardModel model = new HazardModel(json);
        JSONObject st = json.optJSONObject("selfTest");
        if (st != null) {
            double[] win = vec(st.getJSONArray("window"));
            double[] expect = vec(st.getJSONArray("features"));
            double[] got = extractFeatures(win);
            for (int i = 0; i < expect.length; i++) {
                if (Math.abs(expect[i] - got[i]) > 1e-3) throw new IllegalStateException("feature " + i + " mismatch");
            }
            if (!model.classes[model.argmax(model.predict(win))].equals(st.getString("predicted"))) {
                throw new IllegalStateException("self-test prediction mismatch");
            }
        }
        return model;
    }

    public static double[] extractFeatures(double[] w) {
        int n = w.length;
        double mx = Double.NEGATIVE_INFINITY, mn = Double.POSITIVE_INFINITY;
        double sumAbs = 0, sumSq = 0, sum = 0, maxAbs = 0, firstSq = 0;
        int amax = 0, amin = 0, above = 0, zc = 0;
        for (int i = 0; i < n; i++) {
            double v = w[i];
            if (v > mx) { mx = v; amax = i; }
            if (v < mn) { mn = v; amin = i; }
            double a = Math.abs(v);
            sumAbs += a;
            sumSq += v * v;
            sum += v;
            if (a > maxAbs) maxAbs = a;
            if (a > 0.5) above++;
            if (i < n / 2) firstSq += v * v;
            if (i > 0 && (w[i - 1] >= 0) != (v >= 0)) zc++;
        }
        double mean = sum / n, var = 0;
        for (double v : w) var += (v - mean) * (v - mean);
        double rms = Math.sqrt(sumSq / n);
        return new double[]{
            mx, mn, mx - mn, sumAbs / n, rms, Math.sqrt(var / n),
            zc / (double) (n - 1), amax / (double) (n - 1), amin / (double) (n - 1), (amax - amin) / (double) (n - 1),
            firstSq / (sumSq + 1e-9), above / (double) n, maxAbs / (rms + 1e-6)
        };
    }

    /** Class probabilities for a window of windowSize samples (g units). */
    public double[] predict(double[] window) {
        double[] f = extractFeatures(window);
        double[] x = new double[f.length];
        for (int i = 0; i < f.length; i++) x[i] = (f[i] - mean[i]) / std[i];
        double[] h = new double[b1.length];
        for (int j = 0; j < h.length; j++) {
            double s = b1[j];
            for (int i = 0; i < x.length; i++) s += x[i] * w1[i][j];
            h[j] = Math.tanh(s);
        }
        double[] z = new double[b2.length];
        double max = Double.NEGATIVE_INFINITY;
        for (int k = 0; k < z.length; k++) {
            double s = b2[k];
            for (int j = 0; j < h.length; j++) s += h[j] * w2[j][k];
            z[k] = s;
            max = Math.max(max, s);
        }
        double total = 0;
        for (int k = 0; k < z.length; k++) { z[k] = Math.exp(z[k] - max); total += z[k]; }
        for (int k = 0; k < z.length; k++) z[k] /= total;
        return z;
    }

    public int argmax(double[] p) {
        int best = 0;
        for (int i = 1; i < p.length; i++) if (p[i] > p[best]) best = i;
        return best;
    }

    private static double[] vec(JSONArray a) throws Exception {
        double[] v = new double[a.length()];
        for (int i = 0; i < v.length; i++) v[i] = a.getDouble(i);
        return v;
    }

    private static double[][] mat(JSONArray a) throws Exception {
        double[][] m = new double[a.length()][];
        for (int i = 0; i < m.length; i++) m[i] = vec(a.getJSONArray(i));
        return m;
    }
}
