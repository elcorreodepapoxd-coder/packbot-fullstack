/*
 * PackBot - ESP32 Wi-Fi bridge
 * Target: classic ESP32 DevKit / ESP32-WROOM using Arduino framework.
 *
 * UART2 link to STM32:
 *   ESP32 GPIO16 (RX2) <- STM32 PA2 (USART2_TX)
 *   ESP32 GPIO17 (TX2) -> STM32 PA3 (USART2_RX)
 *   ESP32 GND          -- STM32 GND
 *
 * The default build uses the public PackBot Express API hosted on Render.
 * Configure Wi-Fi credentials, the API's public HTTPS URL, and ROBOT_API_KEY.
 * The ESP32 can use any internet-connected Wi-Fi network; it does not need to
 * share a LAN with the dashboard or Render. TLS certificate verification is on.
 *
 * For bench-only UART tests, set PACKBOT_USE_SERVER_API to 0. In that mode,
 * send START or STOP through the USB Serial Monitor at 115200 baud.
 */

#include <Arduino.h>
#include <ArduinoJson.h>

#define PACKBOT_USE_SERVER_API 1
/* Recent Arduino-ESP32 cores provide the regularly maintained Mozilla root
 * bundle. Set this to 0 only if your core lacks useBuiltinCACertBundle(); the
 * included render_ca_bundle.h then provides explicit Render-compatible roots. */
#define PACKBOT_USE_BUILTIN_CA_BUNDLE 0

#if PACKBOT_USE_SERVER_API
  #include <WiFi.h>
  #include <HTTPClient.h>
  #include <time.h>
  #if !PACKBOT_USE_BUILTIN_CA_BUNDLE
    #include <WiFiClientSecure.h>
    #include "render_ca_bundle.h"
  #endif
#endif

/* ----------------------------- Configuration ----------------------------- */

static const int STM32_RX_PIN = 16;   // ESP32 RX2 receives STM32 PA2 TX
static const int STM32_TX_PIN = 17;   // ESP32 TX2 transmits to STM32 PA3 RX
static const uint32_t STM32_BAUD = 115200;

static const char *ROBOT_ID = "packbot-01";

#if PACKBOT_USE_SERVER_API
static const char *WIFI_SSID = "YOUR_WIFI_SSID";
static const char *WIFI_PASSWORD = "YOUR_WIFI_PASSWORD";
/* Render Web Service public URL; use HTTPS and omit the trailing slash. */
static const char *API_BASE_URL = "https://YOUR-API-SERVICE.onrender.com";
static const char *ROBOT_API_KEY = "PASTE_THE_ROBOT_API_KEY_FROM_RENDER";

/* Set to 1 only for a trusted local bench server using plain HTTP. Never use
 * this for the public Render deployment. */
#define PACKBOT_ALLOW_INSECURE_LOCAL_HTTP 0

/* These routes are implemented by the PackBot Express backend bundled with
 * this project. Keep these paths synchronized if you customize the API. */
static const char *COMMAND_POLL_PATH = "/api/robot/commands/next";
static const char *CLASSIFY_PATH = "/api/robot/classify";
static const char *EVENT_PATH = "/api/robot/events";

static const uint32_t WIFI_RETRY_INTERVAL_MS = 10000;
static const uint32_t COMMAND_POLL_INTERVAL_MS = 2000;
#endif

/* ------------------------------- UART state ------------------------------- */

HardwareSerial STM32Serial(2);
static String stm32Line;
static String usbLine;
static uint32_t lastConsoleHelpMs = 0;

#if PACKBOT_USE_SERVER_API
static uint32_t lastWiFiAttemptMs = 0;
static uint32_t lastCommandPollMs = 0;
static bool ntpConfigured = false;
static bool clockReadyReported = false;
static uint32_t lastNtpWaitLogMs = 0;
#if !PACKBOT_USE_BUILTIN_CA_BUNDLE
static WiFiClientSecure tlsClient;
#endif
#if PACKBOT_ALLOW_INSECURE_LOCAL_HTTP
static WiFiClient plainClient;
#endif
#endif

/* ------------------------------ JSON helpers ------------------------------ */

static void sendJsonToSTM32(JsonDocument &doc)
{
    serializeJson(doc, STM32Serial);
    STM32Serial.println();
}

static void sendSimpleCommand(const char *type)
{
    StaticJsonDocument<96> doc;
    doc["type"] = type;
    sendJsonToSTM32(doc);
}

static void sendClassificationResult(uint32_t requestId,
                                     const String &status,
                                     const String &category = "")
{
    StaticJsonDocument<160> doc;
    doc["type"] = "RESULT";
    doc["requestId"] = requestId;
    doc["status"] = status;
    if (status == "OK") {
        doc["category"] = category;
    }
    sendJsonToSTM32(doc);

    Serial.print("[STM32 <-] classification result, requestId=");
    Serial.print(requestId);
    Serial.print(" status=");
    Serial.print(status);
    if (status == "OK") {
        Serial.print(" category=");
        Serial.print(category);
    }
    Serial.println();
}

/* ---------------------------- Demo classifier ----------------------------- */

static String demoCategoryForUid(const String &uid)
{
    /* Optional fixed examples. Replace these with the UIDs printed by your
     * RFID cards if you prefer fixed test outcomes. */
    if (uid.equalsIgnoreCase("A1B2C3D4")) return "OFFICE";
    if (uid.equalsIgnoreCase("11223344")) return "BOOKS";
    if (uid.equalsIgnoreCase("DEADBEEF")) return "TOYS";

    /* Fallback keeps results repeatable for any card: the last UID byte is
     * mapped to one of the three categories. */
    String lastByte = uid;
    if (lastByte.length() >= 2) {
        lastByte = lastByte.substring(lastByte.length() - 2);
    }
    char *endPtr = nullptr;
    unsigned long value = strtoul(lastByte.c_str(), &endPtr, 16);
    if (endPtr == lastByte.c_str()) value = 0;

    switch (value % 3UL) {
        case 0: return "OFFICE";
        case 1: return "BOOKS";
        default: return "TOYS";
    }
}

/* ------------------------------- HTTP API --------------------------------- */

#if PACKBOT_USE_SERVER_API

static bool ensureClockIsSynchronized()
{
    // TLS certificate validation requires a sensible system clock.
    if (time(nullptr) >= 1767225600) { // 2026-01-01 UTC
        if (!clockReadyReported) {
            Serial.println("[NTP] clock synchronized; HTTPS certificate validation ready.");
            clockReadyReported = true;
        }
        return true;
    }

    if (!ntpConfigured) {
        Serial.println("[NTP] requesting clock synchronization for HTTPS...");
        configTime(0, 0, "pool.ntp.org", "time.cloudflare.com", "time.google.com");
        ntpConfigured = true;
        lastNtpWaitLogMs = millis();
    } else if ((millis() - lastNtpWaitLogMs) >= 10000U) {
        lastNtpWaitLogMs = millis();
        Serial.println("[NTP] still waiting for network time; HTTPS requests are paused.");
    }

    // SNTP runs asynchronously. Do not block the UART loop while waiting.
    return false;
}

static bool ensureWiFiConnected()
{
    if (WiFi.status() == WL_CONNECTED) return ensureClockIsSynchronized();

    uint32_t now = millis();
    if ((now - lastWiFiAttemptMs) >= WIFI_RETRY_INTERVAL_MS) {
        lastWiFiAttemptMs = now;
        Serial.println("[Wi-Fi] reconnecting...");
        WiFi.disconnect();
        WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    }
    return false;
}

static bool beginApiRequest(HTTPClient &http, const String &url)
{
    if (url.startsWith("https://")) {
#if PACKBOT_USE_BUILTIN_CA_BUNDLE
        // The built-in Mozilla trust store supports the public CAs used by Render.
        http.useBuiltinCACertBundle();
        return http.begin(url);
#else
        tlsClient.setCACert(PACKBOT_RENDER_CA_BUNDLE);
        tlsClient.setTimeout(8000);
        return http.begin(tlsClient, url);
#endif
    }
#if PACKBOT_ALLOW_INSECURE_LOCAL_HTTP
    if (url.startsWith("http://")) return http.begin(plainClient, url);
#endif
    Serial.println("[TLS] Refusing non-HTTPS API URL. Use the Render https:// URL.");
    return false;
}

static bool httpPostJson(const char *path, const String &payload,
                         String &responseBody)
{
    if (!ensureWiFiConnected()) return false;

    HTTPClient http;
    String url = String(API_BASE_URL) + path;
    http.setTimeout(8000);
    http.setConnectTimeout(8000);
    if (!beginApiRequest(http, url)) return false;

    http.addHeader("Content-Type", "application/json");
    http.addHeader("X-Robot-Key", ROBOT_API_KEY);
    http.addHeader("X-Robot-Id", ROBOT_ID);
    int statusCode = http.POST(payload);
    responseBody = http.getString();
    http.end();

    Serial.print("[HTTP POST] ");
    Serial.print(path);
    Serial.print(" -> ");
    Serial.println(statusCode);

    return (statusCode >= 200 && statusCode < 300);
}

static void classifyWithServer(uint32_t requestId, const String &uid)
{
    StaticJsonDocument<192> requestDoc;
    requestDoc["robotId"] = ROBOT_ID;
    requestDoc["requestId"] = requestId;
    requestDoc["uid"] = uid;

    String payload;
    serializeJson(requestDoc, payload);

    String responseBody;
    if (!httpPostJson(CLASSIFY_PATH, payload, responseBody)) {
        sendClassificationResult(requestId, "ERROR");
        return;
    }

    StaticJsonDocument<256> responseDoc;
    DeserializationError error = deserializeJson(responseDoc, responseBody);
    if (error) {
        Serial.print("[API] invalid classification JSON: ");
        Serial.println(error.c_str());
        sendClassificationResult(requestId, "ERROR");
        return;
    }

    String status = responseDoc["status"] | "ERROR";
    String category = responseDoc["category"] | "";
    if ((status == "OK") &&
        ((category == "OFFICE") || (category == "BOOKS") ||
         (category == "TOYS"))) {
        sendClassificationResult(requestId, "OK", category);
    } else if (status == "NOT_FOUND") {
        sendClassificationResult(requestId, "NOT_FOUND");
    } else {
        sendClassificationResult(requestId, "ERROR");
    }
}

static void reportEventToServer(const String &state, float batteryVoltage = -1.0f)
{
    StaticJsonDocument<192> doc;
    doc["robotId"] = ROBOT_ID;
    doc["state"] = state;
    if (batteryVoltage >= 0.0f) doc["batteryVoltage"] = batteryVoltage;

    String payload;
    serializeJson(doc, payload);
    String response;
    (void)httpPostJson(EVENT_PATH, payload, response);
}

static void pollServerForStartCommand()
{
    if (!ensureWiFiConnected()) return;

    uint32_t now = millis();
    if ((now - lastCommandPollMs) < COMMAND_POLL_INTERVAL_MS) return;
    lastCommandPollMs = now;

    HTTPClient http;
    String url = String(API_BASE_URL) + COMMAND_POLL_PATH +
                 "?robotId=" + ROBOT_ID;
    http.setTimeout(6000);
    http.setConnectTimeout(6000);
    if (!beginApiRequest(http, url)) return;
    http.addHeader("X-Robot-Key", ROBOT_API_KEY);
    http.addHeader("X-Robot-Id", ROBOT_ID);

    int statusCode = http.GET();
    String body = http.getString();
    http.end();

    if (statusCode != 200) return;

    StaticJsonDocument<192> doc;
    if (deserializeJson(doc, body)) return;

    String command = doc["command"] | "";
    if (command.length() == 0) command = doc["type"] | "";

    if (command == "START") {
        Serial.println("[API] START command received");
        sendSimpleCommand("START");
    } else if (command == "STOP") {
        Serial.println("[API] STOP command received");
        sendSimpleCommand("STOP");
    }
}

#endif /* PACKBOT_USE_SERVER_API */

/* --------------------------- STM32 message parser ------------------------- */

static void handleClassifyRequest(JsonDocument &doc)
{
    uint32_t requestId = doc["requestId"] | 0UL;
    String uid = doc["uid"] | "";

    Serial.print("[STM32 ->] CLASSIFY uid=");
    Serial.print(uid);
    Serial.print(" requestId=");
    Serial.println(requestId);

    if ((uid.length() == 0) || (requestId == 0UL)) {
        sendClassificationResult(requestId, "ERROR");
        return;
    }

#if PACKBOT_USE_SERVER_API
    classifyWithServer(requestId, uid);
#else
    String category = demoCategoryForUid(uid);
    Serial.print("[DEMO] UID ");
    Serial.print(uid);
    Serial.print(" -> ");
    Serial.println(category);
    sendClassificationResult(requestId, "OK", category);
#endif
}

static void handleStatusMessage(JsonDocument &doc)
{
    String state = doc["state"] | "UNKNOWN";

    if (state == "SENSOR_DEBUG") {
        Serial.print("[SENSORS] IR_LEFT=");
        Serial.print((unsigned int)(doc["irLeft"] | 0U));
        Serial.print(" IR_RIGHT=");
        Serial.print((unsigned int)(doc["irRight"] | 0U));
        Serial.print(" IR_TRAY=");
        Serial.print((unsigned int)(doc["tray"] | 0U));
        Serial.print(" DIST_CM=");
        Serial.println((unsigned int)(doc["distanceCm"] | 0U));
        return;
    }

    Serial.print("[STM32 STATUS] ");
    Serial.print(state);
    if (!doc["voltage"].isNull()) {
        Serial.print(" V=");
        Serial.print(doc["voltage"].as<float>(), 2);
    }
    Serial.println();

#if PACKBOT_USE_SERVER_API
    float batteryVoltage = doc["voltage"] | -1.0f;
    reportEventToServer(state, batteryVoltage);
#endif
}

static void processSTM32Line(const String &line)
{
    StaticJsonDocument<256> doc;
    DeserializationError error = deserializeJson(doc, line);
    if (error) {
        Serial.print("[UART] invalid JSON from STM32: ");
        Serial.println(line);
        return;
    }

    String type = doc["type"] | "";
    if (type == "CLASSIFY") {
        handleClassifyRequest(doc);
    } else if (type == "STATUS") {
        handleStatusMessage(doc);
    } else {
        Serial.print("[UART] unknown message type: ");
        Serial.println(type);
    }
}

static void pollSTM32Serial()
{
    while (STM32Serial.available() > 0) {
        char c = (char)STM32Serial.read();
        if (c == '\n') {
            stm32Line.trim();
            if (stm32Line.length() > 0) processSTM32Line(stm32Line);
            stm32Line = "";
        } else if (c != '\r') {
            if (stm32Line.length() < 220) {
                stm32Line += c;
            } else {
                stm32Line = ""; // drop a malformed/overlong line
            }
        }
    }
}

/* ---------------------------- USB test console ---------------------------- */

static void processUsbCommand(const String &command)
{
    String cmd = command;
    cmd.trim();
    cmd.toUpperCase();

    if (cmd == "START") {
        Serial.println("[CONSOLE] sending START to STM32");
        sendSimpleCommand("START");
    } else if (cmd == "STOP") {
        Serial.println("[CONSOLE] sending STOP to STM32");
        sendSimpleCommand("STOP");
    } else if ((cmd == "TEST_MA") || (cmd == "TEST_MB") ||
               (cmd == "TEST_FWD") || (cmd == "TEST_REV") ||
               (cmd == "TEST_STOP")) {
        Serial.print("[CONSOLE] sending ");
        Serial.print(cmd);
        Serial.println(" to STM32");
        sendSimpleCommand(cmd.c_str());
    } else if (cmd == "HELP" || cmd == "?") {
        Serial.println("Commands: START, STOP, TEST_MA, TEST_MB, TEST_FWD, TEST_REV, TEST_STOP, HELP");
    } else if (cmd.length() > 0) {
        Serial.println("Unknown command. Type HELP.");
    }
}

static void pollUsbConsole()
{
    while (Serial.available() > 0) {
        char c = (char)Serial.read();
        if (c == '\n') {
            processUsbCommand(usbLine);
            usbLine = "";
        } else if (c != '\r') {
            if (usbLine.length() < 80) usbLine += c;
            else usbLine = "";
        }
    }
}

/* -------------------------------- Arduino --------------------------------- */

void setup()
{
    Serial.begin(115200);
    STM32Serial.begin(STM32_BAUD, SERIAL_8N1, STM32_RX_PIN, STM32_TX_PIN);
    delay(300);

    Serial.println();
    Serial.println("====================================");
    Serial.println(" PackBot ESP32 bridge starting");
#if PACKBOT_USE_SERVER_API
    Serial.println(" Mode: Wi-Fi / Express API");
    WiFi.mode(WIFI_STA);
    WiFi.setAutoReconnect(true);
    WiFi.setSleep(false);
    WiFi.begin(WIFI_SSID, WIFI_PASSWORD);
    lastWiFiAttemptMs = millis();
    Serial.println(" HTTPS certificate validation enabled (no setInsecure).");
#if PACKBOT_USE_BUILTIN_CA_BUNDLE
    Serial.println(" TLS trust: built-in Mozilla CA bundle.");
#else
    Serial.println(" TLS trust: bundled Render CA roots.");
#endif
#else
    Serial.println(" Mode: UART demo (no Wi-Fi / backend)");
    Serial.println(" Type START or STOP in Serial Monitor at 115200 baud.");
#endif
    Serial.println(" UART2: GPIO16 RX <- STM32 PA2 TX");
    Serial.println("        GPIO17 TX -> STM32 PA3 RX");
    Serial.println("====================================");
}

void loop()
{
    pollSTM32Serial();
    pollUsbConsole();

#if PACKBOT_USE_SERVER_API
    pollServerForStartCommand();
#endif

    delay(2);
}
