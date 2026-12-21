package com.roadbump.app;

import static org.junit.Assert.assertEquals;

import com.roadbump.app.ReportQueue.Result;

import org.json.JSONObject;
import org.junit.Test;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

public class ReportQueueTest {
    private static final long NOW = 1_800_000_000_000L;

    private static class MemoryStore implements ReportQueue.Store {
        String json = "";
        @Override public String load() { return json; }
        @Override public void save(String j) { json = j; }
    }

    private final MemoryStore store = new MemoryStore();
    private final List<Integer> tried = new ArrayList<>();

    private void add(int n, long at) throws Exception {
        ReportQueue.add(store, new JSONObject().put("n", n), at);
    }

    private int drain(Result... answers) {
        tried.clear();
        return ReportQueue.drain(store, b -> {
            tried.add(b.optInt("n"));
            return answers[Math.min(tried.size(), answers.length) - 1];
        }, NOW);
    }

    @Test
    public void offlineReportsWaitAndGoOutInOrder() throws Exception {
        for (int i = 1; i <= 3; i++) add(i, NOW);
        assertEquals(0, drain(Result.STOP));
        assertEquals(Arrays.asList(1), tried);
        assertEquals(3, ReportQueue.size(store));
        assertEquals(3, drain(Result.SENT));
        assertEquals(Arrays.asList(1, 2, 3), tried);
        assertEquals(0, ReportQueue.size(store));
    }

    @Test
    public void connectionLostMidwayKeepsTheRest() throws Exception {
        for (int i = 1; i <= 3; i++) add(i, NOW);
        assertEquals(1, drain(Result.SENT, Result.STOP));
        assertEquals(2, ReportQueue.size(store));
    }

    @Test
    public void oneFailingReportDoesNotBlockOthers() throws Exception {
        for (int i = 1; i <= 3; i++) add(i, NOW);
        assertEquals(2, drain(Result.RETRY, Result.SENT, Result.SENT));
        drain(Result.SENT);
        assertEquals(Arrays.asList(1), tried);
    }

    @Test
    public void stopsAfterThreeFailuresAndKeepsAll() throws Exception {
        for (int i = 1; i <= 5; i++) add(i, NOW);
        assertEquals(0, drain(Result.RETRY));
        assertEquals(3, tried.size());
        assertEquals(5, ReportQueue.size(store));
    }

    @Test
    public void dropsRejectedAndWeekOldReports() throws Exception {
        add(1, NOW - ReportQueue.MAX_AGE_MS - 1);
        add(2, NOW);
        assertEquals(0, drain(Result.REJECTED));
        assertEquals(Arrays.asList(2), tried);
        assertEquals(0, ReportQueue.size(store));
    }

    @Test
    public void keepsTheNewest200() throws Exception {
        for (int i = 1; i <= 201; i++) add(i, NOW);
        assertEquals(200, drain(Result.SENT));
        assertEquals(Integer.valueOf(2), tried.get(0));
    }

    @Test
    public void judgesServerAnswers() {
        assertEquals(Result.SENT, ReportQueue.judge(201, "{\"success\":true}"));
        assertEquals(Result.STOP, ReportQueue.judge(200, "<html>Log in to Wi-Fi</html>"));
        assertEquals(Result.STOP, ReportQueue.judge(302, ""));
        assertEquals(Result.STOP, ReportQueue.judge(429, ""));
        assertEquals(Result.RETRY, ReportQueue.judge(503, ""));
        assertEquals(Result.RETRY, ReportQueue.judge(401, ""));
        assertEquals(Result.REJECTED, ReportQueue.judge(400, ""));
    }
}
