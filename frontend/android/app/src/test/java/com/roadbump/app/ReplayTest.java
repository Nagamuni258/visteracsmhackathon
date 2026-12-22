package com.roadbump.app;

import static org.junit.Assert.assertEquals;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;

/** The Java detector must give exactly what the web app gives for the same recording (test/motion.test.mjs). */
public class ReplayTest {
    private static String text(String path) throws Exception {
        return new String(Files.readAllBytes(new File("../../" + path).toPath()), StandardCharsets.UTF_8);
    }

    @Test
    public void sameSamplesAndSameDecisionAsTheWebApp() throws Exception {
        HazardModel model = HazardModel.parse(text("public/models/hazardModel.json"));
        JSONArray cases = new JSONArray(text("test/fixtures/motion.json"));
        assertEquals(4, cases.length());
        for (int c = 0; c < cases.length(); c++) {
            JSONObject expected = cases.getJSONObject(c);
            JSONArray in = expected.getJSONArray("input"), out = expected.getJSONArray("output");
            List<Double> got = new ArrayList<>();
            List<BumpDetector.Bump> bumps = new ArrayList<>();
            MotionFilter filter = new MotionFilter();
            BumpDetector detector = new BumpDetector();
            for (int i = 0; i < in.length(); i++) {
                JSONArray r = in.getJSONArray(i);
                filter.push(r.getDouble(0), r.getDouble(1), r.getDouble(2), r.getDouble(3), g -> {
                    got.add(g);
                    BumpDetector.Bump b = detector.push(g, filter.up, 0.45, w -> {
                        double[] p = model.predict(w);
                        return new BumpDetector.Vote(model.classes[model.argmax(p)], p[model.argmax(p)]);
                    }, 0.6);
                    if (b != null) bumps.add(b);
                });
            }
            assertEquals(out.length(), got.size());
            for (int i = 0; i < got.size(); i++) assertEquals("sample " + i, out.getDouble(i), got.get(i), 1e-6);

            JSONArray want = expected.getJSONArray("bumps");
            assertEquals(want.length(), bumps.size());
            for (int i = 0; i < bumps.size(); i++) {
                JSONObject w = want.getJSONObject(i);
                BumpDetector.Bump b = bumps.get(i);
                assertEquals(w.getString("type"), b.vote.type);
                assertEquals(w.getDouble("confidence"), b.vote.confidence, 1e-4);
                assertEquals(w.getDouble("peak"), b.peak, 1e-5);
                assertEquals(w.getBoolean("accepted"), b.accepted);
                assertEquals(w.getBoolean("handled"), b.handled);
            }
        }
    }
}
