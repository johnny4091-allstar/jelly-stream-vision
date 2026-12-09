// Adds a native Android crash reporter. If the app crashes in Java/Kotlin code (where the JavaScript
// recovery screen can't help, e.g. while starting up), it posts the error, the app version and the
// Android version and phone model to the website's /api/crash before the app closes, then lets
// Android handle the crash as usual. Nothing else is sent.
const { withDangerousMod, withMainApplication } = require('expo/config-plugins');
const fs = require('fs');
const path = require('path');

const REPORT_URL = 'https://news-hammer.netlify.app/api/crash';

// Also makes the app's networking skip a stored cookie Android can't parse instead of crashing.
// On Android 17 (Galaxy S26 Ultra) OkHttp's JavaNetCookieJar threw StringIndexOutOfBoundsException
// in decodeHeaderAsJavaNetCookies on a one-character cookie header for a news site, closing the app
// on every launch. This cookie jar does what React Native's does, but returns no cookies for that
// request when reading them fails.
const safeCookieJar = (pkg) => `package ${pkg}

import com.facebook.react.modules.network.CookieJarContainer
import okhttp3.Cookie
import okhttp3.CookieJar
import okhttp3.Headers
import okhttp3.HttpUrl

/** React Native's cookie jar container, but a cookie Android can't parse can't crash a request. */
class SafeCookieJarContainer : CookieJarContainer {
  @Volatile private var cookieJar: CookieJar? = null

  override fun setCookieJar(cookieJar: CookieJar) {
    this.cookieJar = cookieJar
  }

  override fun removeCookieJar() {
    cookieJar = null
  }

  override fun saveFromResponse(url: HttpUrl, cookies: List<Cookie>) {
    try {
      cookieJar?.saveFromResponse(url, cookies)
    } catch (_: Exception) {
    }
  }

  override fun loadForRequest(url: HttpUrl): List<Cookie> {
    val cookies = try {
      cookieJar?.loadForRequest(url) ?: return emptyList()
    } catch (_: Exception) {
      return emptyList()
    }
    return cookies.filter {
      try {
        Headers.Builder().add(it.name(), it.value())
        true
      } catch (_: IllegalArgumentException) {
        false
      }
    }
  }
}
`;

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
      fs.writeFileSync(path.join(dir, 'SafeCookieJarContainer.kt'), safeCookieJar(pkg));
      return cfg;
    },
  ]);

  return withMainApplication(config, (cfg) => {
    const main = cfg.modResults;
    if (main.language !== 'kt') throw new Error('withCrashReporter expects a Kotlin MainApplication');
    if (!main.contents.includes('CrashReporter.install(this)')) {
      const updated = main.contents.replace(
        /override fun onCreate\(\)\s*\{/,
        (m) =>
          `${m}\n    CrashReporter.install(this)\n` +
          `    com.facebook.react.modules.network.OkHttpClientProvider.setOkHttpClientFactory {\n` +
          `      com.facebook.react.modules.network.OkHttpClientProvider.createClientBuilder(this).cookieJar(SafeCookieJarContainer()).build()\n` +
          `    }`,
      );
      if (updated === main.contents) throw new Error('withCrashReporter: onCreate() not found in MainApplication.kt');
      main.contents = updated;
    }
    return cfg;
  });
};
