// Adds a native Android crash reporter. If the app crashes in Java/Kotlin code (where the JavaScript
// recovery screen can't help, e.g. while starting up), it posts the error, the app version and the
// Android version and phone model to the website's /api/crash before the app closes, then lets
// Android handle the crash as usual. Nothing else is sent.
const { withDangerousMod, withMainApplication } = require('expo/config-plugins');
const fs = require('fs');
const path = require('path');

const REPORT_URL = 'https://news-hammer.netlify.app/api/crash';

const source = (pkg) => `package ${pkg}

import android.app.Application
import android.os.Build
import java.io.PrintWriter
import java.io.StringWriter
import java.net.HttpURLConnection
import java.net.URL
import org.json.JSONObject

/** Sends a report of a crash that would close the app, then hands the crash to Android. */
object CrashReporter {
  fun install(app: Application) {
    val previous = Thread.getDefaultUncaughtExceptionHandler()
    val version = try {
      app.packageManager.getPackageInfo(app.packageName, 0).versionName ?: "?"
    } catch (e: Exception) {
      "?"
    }
    Thread.setDefaultUncaughtExceptionHandler { thread, error ->
      try {
        val trace = StringWriter().also { error.printStackTrace(PrintWriter(it)) }.toString()
        val body = JSONObject()
          .put("version", version)
          .put("android", "android \${Build.VERSION.RELEASE} (API \${Build.VERSION.SDK_INT}, \${Build.MANUFACTURER} \${Build.MODEL})")
          .put("where", "native:\${thread.name}")
          .put("message", error.toString().take(2000))
          .put("stack", trace.take(6000))
          .toString()
        // Send on its own thread (the crashed one may be the main thread) and wait at most 4 s.
        val sender = Thread {
          try {
            val connection = URL("${REPORT_URL}").openConnection() as HttpURLConnection
            connection.connectTimeout = 3000
            connection.readTimeout = 3000
            connection.requestMethod = "POST"
            connection.doOutput = true
            connection.setRequestProperty("Content-Type", "application/json")
            connection.outputStream.use { it.write(body.toByteArray()) }
            connection.responseCode
            connection.disconnect()
          } catch (_: Exception) {
          }
        }
        sender.start()
        sender.join(4000)
      } catch (_: Throwable) {
      }
      previous?.uncaughtException(thread, error)
    }
  }
}
`;

module.exports = function withCrashReporter(config) {
  const pkg = config.android?.package;
  if (!pkg) throw new Error('withCrashReporter needs android.package');

  config = withDangerousMod(config, [
    'android',
    async (cfg) => {
      const dir = path.join(cfg.modRequest.platformProjectRoot, 'app/src/main/java', ...pkg.split('.'));
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'CrashReporter.kt'), source(pkg));
      return cfg;
    },
  ]);

  return withMainApplication(config, (cfg) => {
    const main = cfg.modResults;
    if (main.language !== 'kt') throw new Error('withCrashReporter expects a Kotlin MainApplication');
    if (!main.contents.includes('CrashReporter.install(this)')) {
      const updated = main.contents.replace(/override fun onCreate\(\)\s*\{/, (m) => `${m}\n    CrashReporter.install(this)`);
      if (updated === main.contents) throw new Error('withCrashReporter: onCreate() not found in MainApplication.kt');
      main.contents = updated;
    }
    return cfg;
  });
};
