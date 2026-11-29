/*
 * RESIK Smart Bin - MODE ALAMAT IP
 * CONTOH: belum diuji di perangkat kamu. Sesuaikan pin & Wi-Fi.
 *
 * 1. Upload sketch ini, buka Serial Monitor (115200). ESP32 menampilkan alamat IP, misalnya 192.168.1.50.
 * 2. Di dashboard Dinas: Monitoring Smart Bin -> Tambah Smart Bin -> aktifkan "Hubungkan ke ESP32 lewat
 *    alamat IP" -> isi IP tadi -> Uji koneksi -> Tambah.
 * 3. Untuk ESP32 lain: upload sketch yang sama, catat IP-nya, tambahkan sebagai Smart Bin baru.
 *
 * Syarat: laptop/HP Dinas yang membuka dashboard satu Wi-Fi dengan ESP32 dan membukanya lewat http://
 * (bukan https). Hasil bacaan otomatis dibagikan ke semua pengguna lewat server.
 * Jika ESP32 ada di jaringan lain, pakai mode kunci perangkat (resik_smartbin_client.ino).
 */
#include <WiFi.h>
#include <WebServer.h>

const char* WIFI_SSID = "NAMA_WIFI";
const char* WIFI_PASS = "PASSWORD_WIFI";
const char* BIN_ID    = "PAS-001";       // samakan dengan ID Smart Bin di dashboard
const int TRIG_PIN = 5, ECHO_PIN = 18;   // sesuaikan dengan wiring

WebServer server(80);

float readDistanceCm() {                 // median dari 5 pembacaan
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

void handleData() {
  server.sendHeader("Access-Control-Allow-Origin", "*");
  server.sendHeader("Access-Control-Allow-Private-Network", "true");
  float d = readDistanceCm();
  if (d < 0) { server.send(503, "application/json", "{\"error\":\"sensor tidak terbaca\"}"); return; }
  server.send(200, "application/json", "{\"id\":\"" + String(BIN_ID) + "\",\"distance\":" + String(d, 1) + "}");
  // tambahkan ,"weight":<kg> jika kamu punya sensor berat
}

void setup() {
  Serial.begin(115200);
  pinMode(TRIG_PIN, OUTPUT);
  pinMode(ECHO_PIN, INPUT);
  WiFi.mode(WIFI_STA);
  WiFi.begin(WIFI_SSID, WIFI_PASS);
  while (WiFi.status() != WL_CONNECTED) { delay(500); Serial.print("."); }
  Serial.println();
  Serial.print("Alamat IP ESP32: "); Serial.println(WiFi.localIP());   // <- masukkan IP ini di dashboard
  server.on("/data", HTTP_GET, handleData);
  server.begin();
}

void loop() { server.handleClient(); }
