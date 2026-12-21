package com.roadbump.app;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertNull;

import org.junit.Test;

public class ReportKeysTest {
    private static final String KEY = "0123456789abcdef0123456789abcdef0123456789abcdef";

    @Test
    public void readsIdAndKeyFromCreatedReport() {
        String body = "{\"success\":true,\"message\":\"Hazard registered\",\"data\":{\"id\":\"6b29505a1bfa8625686e5f67\",\"type\":\"pothole\"},\"deleteKey\":\"" + KEY + "\"}";
        assertArrayEquals(new String[]{"6b29505a1bfa8625686e5f67", KEY}, ReportKeys.parse(body));
    }

    @Test
    public void ignoresMergedFailedAndBrokenResponses() {
        assertNull(ReportKeys.parse("{\"success\":true,\"merged\":true,\"data\":{\"id\":\"a\"}}"));
        assertNull(ReportKeys.parse("{\"success\":false,\"data\":{\"id\":\"a\"},\"deleteKey\":\"" + KEY + "\"}"));
        assertNull(ReportKeys.parse("{\"success\":true,\"data\":{\"id\":\"a\"},\"deleteKey\":\"short\"}"));
        assertNull(ReportKeys.parse("<html>502</html>"));
        assertNull(ReportKeys.parse(""));
    }
}
