/**
 * Curated offline package catalogs for Go and Rust targets so the Studio
 * Plugins browser works even without network access or language registries.
 */

export const GO_PACKAGES = [
  { name: 'github.com/gin-gonic/gin', tag: 'v1.10.0', caps: ['.Net'], description: 'High-performance HTTP web framework and router.', has_ffi: false },
  { name: 'github.com/go-chi/chi/v5', tag: 'v5.1.0', caps: ['.Net'], description: 'Lightweight, idiomatic HTTP router compatible with net/http.', has_ffi: false },
  { name: 'github.com/gorilla/websocket', tag: 'v1.5.3', caps: ['.Net'], description: 'RFC 6455 WebSocket client and server implementation.', has_ffi: false },
  { name: 'modernc.org/sqlite', tag: 'v1.33.1', caps: ['.Fs'], description: 'Pure-Go SQLite database/sql driver (zero CGo).', has_ffi: false },
  { name: 'github.com/jackc/pgx/v5', tag: 'v5.7.1', caps: ['.Net'], description: 'PostgreSQL driver and toolkit for Go.', has_ffi: false },
  { name: 'github.com/robfig/cron/v3', tag: 'v3.0.1', caps: ['.Clock'], description: 'Cron job scheduler with second/minute precision.', has_ffi: false },
  { name: 'github.com/google/uuid', tag: 'v1.6.0', caps: [], description: 'UUID generation and parsing (pure Go).', has_ffi: false },
  { name: 'github.com/joho/godotenv', tag: 'v1.5.1', caps: ['.Env', '.Fs'], description: 'Load environment variables from .env files.', has_ffi: false },
  { name: 'github.com/rs/zerolog', tag: 'v1.33.0', caps: ['.Stdio'], description: 'Zero-allocation structured JSON logger.', has_ffi: false },
  { name: 'github.com/spf13/cobra', tag: 'v1.8.1', caps: ['.Stdio', '.Env'], description: 'CLI framework for subcommands and flags.', has_ffi: false },
  { name: 'github.com/stretchr/testify', tag: 'v1.9.0', caps: [], description: 'Assertions, suites, and mocks for Go tests.', has_ffi: false },
  { name: 'github.com/prometheus/client_golang', tag: 'v1.20.4', caps: ['.Net'], description: 'Prometheus metrics instrumentation library.', has_ffi: false }
];

export const RUST_CRATES = [
  { name: 'axum', tag: '0.7', caps: ['.Net'], description: 'Ergonomic async HTTP framework built on tokio and tower.', has_ffi: false },
  { name: 'tokio', tag: '1', caps: ['.Net', '.Clock', '.Fs'], description: 'Async runtime for Rust networking and background jobs.', has_ffi: false },
  { name: 'serde', tag: '1', caps: [], description: 'Fast zero-copy serialization and deserialization framework.', has_ffi: false },
  { name: 'serde_json', tag: '1', caps: [], description: 'JSON serialization and parsing powered by serde.', has_ffi: false },
  { name: 'rusqlite', tag: '0.32', caps: ['.Fs'], description: 'Ergonomic SQLite wrapper with optional bundled SQLite.', has_ffi: true },
  { name: 'sqlx', tag: '0.8', caps: ['.Net', '.Fs'], description: 'Async SQL toolkit for PostgreSQL, SQLite, and MySQL.', has_ffi: false },
  { name: 'reqwest', tag: '0.12', caps: ['.Net'], description: 'Ergonomic blocking and async HTTP client.', has_ffi: false },
  { name: 'clap', tag: '4', caps: ['.Stdio', '.Env'], description: 'Command-line argument parser with derive macros.', has_ffi: false },
  { name: 'tracing', tag: '0.1', caps: ['.Stdio'], description: 'Structured, async-aware diagnostics and logging.', has_ffi: false },
  { name: 'anyhow', tag: '1', caps: [], description: 'Flexible error handling for Rust applications.', has_ffi: false },
  { name: 'thiserror', tag: '1', caps: [], description: 'Derive macro for structured library error enums.', has_ffi: false },
  { name: 'chrono', tag: '0.4', caps: ['.Clock'], description: 'Date and time library for Rust.', has_ffi: false }
];

export const ANDROID_PACKAGES = [
  { name: 'androidx.core:core-ktx', tag: '1.13.1', caps: [], description: 'Kotlin extensions for core Android framework APIs.', has_ffi: false },
  { name: 'androidx.activity:activity-compose', tag: '1.9.1', caps: [], description: 'Jetpack Compose integration for Android Activities.', has_ffi: false },
  { name: 'androidx.compose.material3:material3', tag: '1.2.1', caps: [], description: 'Material Design 3 UI components for Jetpack Compose.', has_ffi: false },
  { name: 'androidx.lifecycle:lifecycle-viewmodel-ktx', tag: '2.8.4', caps: [], description: 'Lifecycle-aware ViewModel with Kotlin coroutine scope.', has_ffi: false },
  { name: 'androidx.navigation:navigation-compose', tag: '2.7.7', caps: [], description: 'Type-safe navigation graph for Jetpack Compose screens.', has_ffi: false },
  { name: 'androidx.room:room-runtime', tag: '2.6.1', caps: ['.Fs'], description: 'SQLite persistence library with compile-time SQL verification.', has_ffi: false },
  { name: 'com.squareup.okhttp3:okhttp', tag: '4.12.0', caps: ['.Net'], description: 'HTTP & WebSocket client for Android and JVM.', has_ffi: false },
  { name: 'com.squareup.retrofit2:retrofit', tag: '2.11.0', caps: ['.Net'], description: 'Type-safe HTTP client for Android and JVM REST APIs.', has_ffi: false },
  { name: 'org.jetbrains.kotlinx:kotlinx-coroutines-android', tag: '1.8.1', caps: ['.Clock'], description: 'Structured concurrency and Main dispatcher for Android.', has_ffi: false },
  { name: 'org.jetbrains.kotlinx:kotlinx-serialization-json', tag: '1.6.3', caps: [], description: 'Kotlin multiplatform JSON serialization library.', has_ffi: false },
  { name: 'io.insert-koin:koin-android', tag: '3.5.6', caps: [], description: 'Lightweight dependency injection framework for Kotlin/Android.', has_ffi: false },
  { name: 'junit:junit', tag: '4.13.2', caps: [], description: 'Unit testing framework for JVM and Android local tests.', has_ffi: false }
];

export function searchCatalog(language, query = '') {
  const list = language === 'go' ? GO_PACKAGES : language === 'rust' ? RUST_CRATES : language === 'kotlin' ? ANDROID_PACKAGES : [];
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return list;
  return list.filter((p) =>
    p.name.toLowerCase().includes(q) ||
    p.description.toLowerCase().includes(q) ||
    p.caps.some((c) => c.toLowerCase().includes(q))
  );
}
