package com.roadbump.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;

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
        assertEquals(2, cases.length());
        for (int c = 0; c < cases.length(); c++) {
            JSONObject expected = cases.getJSONObject(c);
            JSONArray in = expected.getJSONArray("input"), out = expected.getJSONArray("output");
            List<Double> got = new ArrayList<>();
            MotionFilter filter = new MotionFilter();
            for (int i = 0; i < in.length(); i++) {
                JSONArray r = in.getJSONArray(i);
                filter.push(r.getDouble(0), r.getDouble(1), r.getDouble(2), r.getDouble(3), got::add);
            }
            assertEquals(out.length(), got.size());
            for (int i = 0; i < got.size(); i++) assertEquals("sample " + i, out.getDouble(i), got.get(i), 1e-6);

            Consensus.Vote vote = detect(model, got);
            assertNotNull(vote);
            assertEquals(expected.getString("type"), vote.type);
            assertEquals(expected.getDouble("confidence"), vote.confidence, 1e-4);
        }
    }

    private static Consensus.Vote detect(HazardModel model, List<Double> samples) {
        double[] w = new double[50];
        Consensus consensus = new Consensus();
        for (double g : samples) {
            System.arraycopy(w, 1, w, 0, 49);
            w[49] = g;
            if (consensus.active) {
                boolean done = consensus.step(() -> {
                    double[] p = model.predict(w);
                    return new Consensus.Vote(model.classes[model.argmax(p)], p[model.argmax(p)]);
                }, 0.6);
                if (done) return consensus.result;
            } else {
                double sum = 0;
                for (double v : w) sum += v * v;
                if (Math.sqrt(sum / 50) >= 0.35) consensus.begin();
            }
        }
        return null;
    }
}
