import org.gradle.api.tasks.Copy

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
}

// FCM (PushMessagingService.kt). google-services.json в репозиторий не кладётся — он у
// того, кто собирает APK. Без файла плагин не применяется: сборка проходит, Firebase не
// инициализируется, и приложение живёт без фоновых пушей (PushSession.firebaseAvailable).
if (file("google-services.json").exists()) {
    apply(plugin = "com.google.gms.google-services")
}

android {
    namespace = "org.zalikus.messenger"
    compileSdk = 35

    defaultConfig {
        applicationId = "org.zalikus.messenger"
        minSdk = 26
        targetSdk = 35
        // Версия сборки, а не заглушка. Стояло versionCode=1 / versionName="1.0" с
        // самого начала, пока десктопы ушли на 0.2b33, — то есть по установленному
        // APK нельзя было понять, какой в нём код.
        //
        // versionCode обязан быть монотонным целым, а схема релизов
        // (MAJOR.MINOR{a|b|r}BUILD) в него не укладывается — считаем как
        // MAJOR*10000 + MINOR*1000 + BUILD: 0.2b33 → 2033. Порядок сохраняется, пока
        // BUILD < 1000, чего с запасом хватает.
        versionCode = 2130
        versionName = "0.2b130"
    }

    // Ключ подписи — debug.keystore разработчика: им подписаны все установленные копии,
    // и апдейтер (AppUpdater.kt) не поставит APK, подписанный другим ключом. Локально
    // Gradle берёт ~/.android/debug.keystore сам; в CI (build.yml) путь задаётся явно —
    // 0.2b102 собрался на раннере чужим ключом при ключе, разложенном в ~/.android.
    System.getenv("ZALI_ANDROID_DEBUG_KEYSTORE")?.takeIf { it.isNotBlank() }?.let { path ->
        signingConfigs.getByName("debug") {
            storeFile = file(path)
            storePassword = "android"
            keyAlias = "androiddebugkey"
            keyPassword = "android"
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    buildFeatures {
        compose = true
        buildConfig = true
    }
}

dependencies {
    val composeBom = platform("androidx.compose:compose-bom:2024.09.02")
    implementation(composeBom)
    implementation("androidx.core:core-ktx:1.13.1")
    implementation("androidx.activity:activity-compose:1.9.2")
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.material3:material3")

    // Native API/WebSocket bridge (NativeBridge.kt) — HTTP client + WS client to
    // sidestep the WebView's CORS enforcement on file:// pages (see class doc).
    implementation("com.squareup.okhttp3:okhttp:4.12.0")
    // WebViewCompat.addDocumentStartJavaScript — injects the bridge before the
    // page's own scripts run, matching iOS's WKUserScript(.atDocumentStart).
    implementation("androidx.webkit:webkit:1.12.1")
    // Фоновые пуши (PushMessagingService.kt, server/src/fcm.rs).
    implementation(platform("com.google.firebase:firebase-bom:33.7.0"))
    implementation("com.google.firebase:firebase-messaging")
}

// Copy the shared web bundle (produced by `python3 scripts/bundle_web.py`) into
// assets before every build, so the WebView always loads the current UI.
val copyWebAssets by tasks.registering(Copy::class) {
    from(rootProject.projectDir.parentFile.parentFile.resolve("web")) {
        include("index.html", "style.css", "app.js")
    }
    // Без значка вкладки: вебвью рисовал его заново на каждую смену высоты (см. bundle_web.py, шаг 6b).
    filteringCharset = "UTF-8"
    filesMatching("index.html") {
        filter { line: String -> if (line.contains("<link rel=\"icon\"")) "" else line }
    }
    into(layout.projectDirectory.dir("src/main/assets/web"))
}
tasks.named("preBuild") { dependsOn(copyWebAssets) }
