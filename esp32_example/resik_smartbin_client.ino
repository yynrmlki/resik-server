/*
 * RESIK Smart Bin -> kirim data ke server RESIK
 * CONTOH: belum diuji di perangkat kamu. Sesuaikan pin, Wi-Fi, URL, dan kunci.
 *
 * Cara pakai:
 *  1. Di dashboard Dinas: Monitoring Smart Bin -> Tambah Smart Bin -> salin URL & kunci perangkat.
 *  2. Isi SERVER_URL dan DEVICE_KEY di bawah, lalu upload ke ESP32.
 *  3. Smart Bin otomatis muncul Online di semua dashboard. Untuk Smart Bin lain,
 *     buat Smart Bin baru di dashboard (kunci berbeda) dan upload sketch ini ke ESP32 lain.
 *
 * Jika firmware kamu sudah ada (servo, dsb.), cukup salin fungsi sendToServer()
 * dan panggil tiap SEND_MS dari loop() kamu.
 */
#include <WiFi.h>
#include <WiFiClientSecure.h>
#include <HTTPClient.h>

const char* WIFI_SSID  = "NAMA_WIFI";
const char* WIFI_PASS  = "PASSWORD_WIFI";
const char* SERVER_URL = "https://ALAMAT-SERVER-KAMU/api/device/ingest";
const char* DEVICE_KEY = "rk_ISI_KUNCI_DARI_DASHBOARD";

const int  TRIG_PIN = 5;            // sesuaikan dengan wiring sensor ultrasonik
const int  ECHO_PIN = 18;
const bool HAS_WEIGHT_SENSOR = false; // true jika kamu sudah punya pembacaan berat
const unsigned long SEND_MS = 5000;   // kirim tiap 5 detik

float readDistanceCm() {              // median dari 5 pembacaan
  float v[5];
  for (int i = 0; i < 5; i++) {
    digitalWrite(TRIG_PIN, LOW);  delayMicroseconds(2);
    digitalWrite(TRIG_PIN, HIGH); delayMicroseconds(10);
    digitalWrite(TRIG_PIN, LOW);
    long us = pulseIn(ECHO_PIN, HIGH, 30000);
    v[i] = us > 0 ? us * 0.0343f / 2.0f : -1;
    delay(30);
  }
  for (int i = 0; i < 4; i++) for (int j = i + 1; j < 5; j++) if (v[j] < v[i]) { float t = v[i]; v[i] = v[j]; v[j] = t; }
  return v[2];
}

float readWeightKg() { return 0; }    // isi dengan pembacaan HX711 kamu jika ada

bool sendToServer(float distanceCm, float weightKg) {
  if (WiFi.status() != WL_CONNECTED) return false;
  String body = "{\"distance\":" + String(distanceCm, 1);
  if (HAS_WEIGHT_SENSOR) body += ",\"weight\":" + String(weightKg, 2);
  body += "}";

  HTTPClient http;
  WiFiClientSecure secure;
  WiFiClient plain;
  if (String(SERVER_URL).startsWith("https")) {
    secure.setInsecure();             // demo: tidak memverifikasi sertifikat. Untuk produksi pasang root CA.
    http.begin(secure, SERVER_URL);
  } else {
    http.begin(plain, SERVER_URL);
  }
  http.addHeader("Content-Type", "application/json");
  http.addHeader("X-Device-Key", DEVICE_KEY);
  int code = http.POST(body);
  http.end();
  Serial.printf("POST %s -> %d\n", body.c_str(), code);
  return code == 200;
}

void setup() {
  Serial.begin(115200);
  pinMode(TRIG_PIN, OUTPUT);
  pinMode(ECHO_PIN, INPUT);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
}

unsigned long lastSend = 0;
void loop() {
  if (WiFi.status() != WL_CONNECTED) { WiFi.reconnect(); delay(1000); return; }
  if (millis() - lastSend >= SEND_MS) {
    lastSend = millis();
    float d = readDistanceCm();
    if (d > 0) sendToServer(d, HAS_WEIGHT_SENSOR ? readWeightKg() : 0);  // d<0 = sensor gagal membaca
  }
}
