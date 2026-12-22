package com.roadbump.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;

import org.junit.Test;

public class NearbyHazardsTest {
    private static final double LAT = 17.44, LNG = 78.38, M = 1 / 111195.0;

    private static String pin(String id, double north, String extra) {
        return "{\"id\":\"" + id + "\",\"type\":\"pothole\",\"latitude\":" + (LAT + north * M) + ",\"longitude\":" + LNG + ",\"severityLevel\":2,\"status\":\"provisional\"" + extra + "}";
    }

    private static NearbyHazards with(String... pins) throws Exception {
        NearbyHazards n = new NearbyHazards();
        n.load("{\"success\":true,\"data\":[" + String.join(",", pins) + "]}");
        return n;
    }

    @Test
    public void warnsOnceAboutTheNearestHazardAhead() throws Exception {
        NearbyHazards n = with(pin("near", 90, ",\"heading\":null"), pin("far", 180, ""), pin("behind", -40, ""));
        NearbyHazards.Warning w = n.next(LAT, LNG, 0, 60);
        assertEquals("near", w.hazard.id);
        assertEquals(90, w.distance);
        assertNull(n.next(LAT + 5 * M, LNG, 0, 60));
        assertEquals("far", n.next(LAT + 110 * M, LNG, 0, 60).hazard.id);
    }

    @Test
    public void warnsAgainOnTheNextTrip() throws Exception {
        NearbyHazards n = with(pin("a", 90, ""));
        assertNotNull(n.next(LAT, LNG, 0, 60));
        n.next(LAT - 2000 * M, LNG, 0, 60);
        assertNotNull(n.next(LAT, LNG, 0, 60));
    }

    @Test
    public void ignoresOppositeLaneAndClosedHazards() throws Exception {
        assertNull(with(pin("a", 90, ",\"heading\":180")).next(LAT, LNG, 0, 60));
        assertEquals(0, with(pin("a", 90, ",\"civicStatus\":\"resolved\""), pin("b", 90, "").replace("provisional", "flagged")).size());
    }

    @Test
    public void slowTrafficIsWarnedLater() throws Exception {
        assertNull(with(pin("a", 90, "")).next(LAT, LNG, 0, 20));
    }

    @Test
    public void saysPossibleUntilASecondPersonConfirms() throws Exception {
        String sensor = ",\"source\":\"background_service\",\"confirmations\":";
        assertEquals(true, with(pin("a", 90, sensor + 1)).next(LAT, LNG, 0, 60).hazard.unconfirmed);
        assertEquals(false, with(pin("a", 90, sensor + 2)).next(LAT, LNG, 0, 60).hazard.unconfirmed);
        assertEquals(false, with(pin("a", 90, ",\"source\":\"camera_citizen\",\"confirmations\":1")).next(LAT, LNG, 0, 60).hazard.unconfirmed);
    }

    @Test
    public void aBrokenAnswerKeepsTheOldList() throws Exception {
        NearbyHazards n = with(pin("a", 90, ""));
        assertThrows(Exception.class, () -> n.load("<html>Log in to Wi-Fi</html>"));
        assertThrows(Exception.class, () -> n.load("{\"success\":false}"));
        assertEquals(1, n.size());
    }
}
