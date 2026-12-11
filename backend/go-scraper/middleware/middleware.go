package middleware

import (
	"compress/gzip"
	"crypto/subtle"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

type gzipResponseWriter struct {
	http.ResponseWriter
	Writer io.Writer
}

func (w gzipResponseWriter) Write(b []byte) (int, error) {
	return w.Writer.Write(b)
}

func GzipMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			next.ServeHTTP(w, r)
			return
		}

		if strings.HasPrefix(r.URL.Path, "/api/proxy") || strings.HasPrefix(r.URL.Path, "/api/stream") {
			next.ServeHTTP(w, r)
			return
		}

		w.Header().Set("Content-Encoding", "gzip")
		gz := gzip.NewWriter(w)
		defer gz.Close()

		gzw := gzipResponseWriter{Writer: gz, ResponseWriter: w}
		next.ServeHTTP(gzw, r)
	})
}

type ErrorMetrics struct {
	Total        uint64 `json:"total"`
	RateLimits   uint64 `json:"rateLimits"`
	NotFounds    uint64 `json:"notFounds"`
	Internal     uint64 `json:"internal"`
	DonorBans    uint64 `json:"donorBans"`
}

type CategoryMetrics struct {
	Movies uint64 `json:"movies"`
	Series uint64 `json:"series"`
	Radio  uint64 `json:"radio"`
	Music  uint64 `json:"music"`
	Adult  uint64 `json:"adult"`
}


type DonorMetrics struct {
	LiftwRequests uint64 `json:"liftwRequests"`
	LiftwFails    uint64 `json:"liftwFails"`
}

type RecentError struct {
	Timestamp string `json:"timestamp"`
	Path      string `json:"path"`
	Status    int    `json:"status"`
	Message   string `json:"message"`
}

type ServerMetrics struct {
	StartTime          int64           `json:"startTime"`
	TotalRequests      uint64          `json:"totalRequests"`
	SuccessfulRequests uint64          `json:"successfulRequests"`
	UniqueIPs          uint64          `json:"uniqueIPs"`
	Categories         CategoryMetrics `json:"categories"`
	Donors             DonorMetrics    `json:"donors"`
	Errors             ErrorMetrics    `json:"errors"`
	RecentErrors       []RecentError   `json:"recentErrors"`
}

var (
	GlobalMetrics = ServerMetrics{
		StartTime:    time.Now().UnixMilli(),
		RecentErrors: make([]RecentError, 0),
	}
	metricsMutex  sync.Mutex
	uniqueIPStore sync.Map
)

// Allowed origins for CORS
var defaultOrigins = []string{
	"https://web.telegram.org",
	"https://media-box.xyz",
	"https://www.media-box.xyz",
	"https://moviemaniak5555.xyz",
	"https://t.me",
}

func isOriginAllowed(origin string) bool {
	if origin == "" {
		return true
	}

	envOrigins := os.Getenv("ALLOWED_ORIGINS")
	if envOrigins != "" {
		for _, o := range strings.Split(envOrigins, ",") {
			if strings.TrimSpace(o) == origin {
				return true
			}
		}
	}

	for _, o := range defaultOrigins {
		if o == origin {
			return true
		}
	}

	if origin == "http://localhost" || strings.HasPrefix(origin, "http://localhost:") ||
		origin == "https://localhost" || strings.HasPrefix(origin, "https://localhost:") ||
		origin == "http://127.0.0.1" || strings.HasPrefix(origin, "http://127.0.0.1:") ||
		origin == "https://127.0.0.1" || strings.HasPrefix(origin, "https://127.0.0.1:") ||
		strings.HasPrefix(origin, "capacitor://") {
		return true
	}

	return false
}

// Global CORS Middleware
func CORSMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		origin := r.Header.Get("Origin")
		if origin != "" {
			if isOriginAllowed(origin) {
				w.Header().Set("Access-Control-Allow-Origin", origin)
				w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS, HEAD")
				w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization, Range, Origin, Accept, X-App-Client, X-Client-Time, X-Session-Id, Icy-MetaData")
				w.Header().Set("Access-Control-Expose-Headers", "Content-Length, Content-Range, Content-Type")
				w.Header().Set("Vary", "Origin")
			} else {
				if r.Method == "OPTIONS" {
					w.WriteHeader(http.StatusForbidden)
					return
				}
			}
		} else {
			w.Header().Set("Access-Control-Allow-Origin", "*")
		}

		if r.Method == "OPTIONS" {
			w.WriteHeader(http.StatusOK)
			return
		}

		next.ServeHTTP(w, r)
	})
}

// Request Metrics Middleware
type statusResponseWriter struct {
	http.ResponseWriter
	statusCode int
}

func (lrw *statusResponseWriter) WriteHeader(code int) {
	lrw.statusCode = code
	lrw.ResponseWriter.WriteHeader(code)
}

func RecordRecentError(path string, status int, msg string) {
	metricsMutex.Lock()
	defer metricsMutex.Unlock()

	errEntry := RecentError{
		Timestamp: time.Now().Format("15:04:05"),
		Path:      path,
		Status:    status,
		Message:   msg,
	}

	GlobalMetrics.RecentErrors = append(GlobalMetrics.RecentErrors, errEntry)
	if len(GlobalMetrics.RecentErrors) > 5 {
		GlobalMetrics.RecentErrors = GlobalMetrics.RecentErrors[len(GlobalMetrics.RecentErrors)-5:]
	}
}

func isAppRoute(path string) bool {
	if strings.HasPrefix(path, "/api/") || strings.HasPrefix(path, "/discover/") {
		if strings.HasPrefix(path, "/api/predict") || strings.HasPrefix(path, "/api/v1/") {
			return false
		}
		return true
	}
	return false
}

func MetricsMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path

		// Filter out bot scan traffic (e.g. /.env, /.streamlit, /openapi.json)
		if !isAppRoute(path) {
			next.ServeHTTP(w, r)
			return
		}

		atomic.AddUint64(&GlobalMetrics.TotalRequests, 1)

		// Unique IP tracking
		ip := getClientIP(r)
		if _, loaded := uniqueIPStore.LoadOrStore(ip, true); !loaded {
			atomic.AddUint64(&GlobalMetrics.UniqueIPs, 1)
		}

		// Category tracking
		queryType := r.URL.Query().Get("type")
		if strings.Contains(path, "/discover/movie") || strings.Contains(path, "/api/movie") || strings.Contains(path, "/api/tmdb/movie") || (strings.Contains(path, "/api/liftw") && queryType != "tv" && queryType != "series") {
			atomic.AddUint64(&GlobalMetrics.Categories.Movies, 1)
		} else if strings.Contains(path, "/discover/tv") || strings.Contains(path, "/api/series") || strings.Contains(path, "/api/tmdb/tv") || (strings.Contains(path, "/api/liftw") && (queryType == "tv" || queryType == "series")) {
			atomic.AddUint64(&GlobalMetrics.Categories.Series, 1)
		} else if strings.Contains(path, "/api/radio") {
			atomic.AddUint64(&GlobalMetrics.Categories.Radio, 1)
		} else if strings.Contains(path, "/api/music") {
			atomic.AddUint64(&GlobalMetrics.Categories.Music, 1)
		} else if strings.Contains(path, "/api/adult") {
			atomic.AddUint64(&GlobalMetrics.Categories.Adult, 1)
		}

		// Donor tracking
		if strings.Contains(path, "/api/liftw") {
			atomic.AddUint64(&GlobalMetrics.Donors.LiftwRequests, 1)
		}

		lrw := &statusResponseWriter{ResponseWriter: w, statusCode: http.StatusOK}
		next.ServeHTTP(lrw, r)

		code := lrw.statusCode
		if code >= 200 && code < 400 {
			atomic.AddUint64(&GlobalMetrics.SuccessfulRequests, 1)
		} else {
			atomic.AddUint64(&GlobalMetrics.Errors.Total, 1)

			if strings.Contains(path, "/api/liftw") {
				atomic.AddUint64(&GlobalMetrics.Donors.LiftwFails, 1)
			}

			switch code {
			case http.StatusNotFound:
				atomic.AddUint64(&GlobalMetrics.Errors.NotFounds, 1)
			case 429:
				atomic.AddUint64(&GlobalMetrics.Errors.RateLimits, 1)
				RecordRecentError(path, code, fmt.Sprintf("HTTP %d error", code))
			case 403:
				// Only donor endpoints returning 403 signify an actual donor IP/domain ban.
				// 403 on /api/proxy or client probes are BotGuard / SSRF blocks.
				if strings.Contains(path, "/api/liftw") {
					atomic.AddUint64(&GlobalMetrics.Errors.DonorBans, 1)
					RecordRecentError(path, code, fmt.Sprintf("HTTP %d error", code))
				}
			default:
				if code >= 500 {
					atomic.AddUint64(&GlobalMetrics.Errors.Internal, 1)
					RecordRecentError(path, code, fmt.Sprintf("HTTP %d error", code))
				}
			}
		}
	})
}

var (
	bannedBots = []string{
		"python-requests",
		"python-urllib",
		"aiohttp",
		"curl/",
		"wget/",
		"go-http-client",
		"scrapy",
		"postmanruntime",
		"httpie",
		"libwww-perl",
		"headlesschrome",
		"phantomjs",
		"httpx",
	}

	scannerPaths = []string{
		"/.env",
		"/.git",
		"/wp-login",
		"/wp-admin",
		"/xmlrpc.php",
		"/phpmyadmin",
		"/actuator",
		"/swagger",
		"/.aws",
		"/config.json",
	}

	ipJail sync.Map
)

// BotGuardMiddleware inspects incoming requests and blocks automated scrapers and scanner bots
func BotGuardMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ip := getClientIP(r)
		now := time.Now()

		// 1. Check if IP is jailed
		if expiryVal, ok := ipJail.Load(ip); ok {
			if expiry, ok := expiryVal.(time.Time); ok && now.Before(expiry) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusForbidden)
				w.Write([]byte(`{"error":"Access temporarily blocked due to automated scraping activity"}`))
				return
			}
			ipJail.Delete(ip)
		}

		path := strings.ToLower(r.URL.Path)

		// 2. Check for vulnerability scanner paths -> Jail IP for 1 hour
		for _, sp := range scannerPaths {
			if strings.HasPrefix(path, sp) {
				ipJail.Store(ip, now.Add(1*time.Hour))
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusForbidden)
				w.Write([]byte(`{"error":"Prohibited path access"}`))
				return
			}
		}

		// Allow CORS preflights, root status, health, config, stats and webhooks without UA scraper inspection
		if r.Method == "OPTIONS" || path == "/" || path == "/api/health" || path == "/api/config" || path == "/api/stats" || strings.HasPrefix(path, "/api/telegram/webhook") {
			next.ServeHTTP(w, r)
			return
		}

		// 3. User-Agent Scraper Check
		ua := strings.ToLower(r.Header.Get("User-Agent"))
		if ua == "" {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusForbidden)
			w.Write([]byte(`{"error":"User-Agent header required"}`))
			return
		}

		for _, bot := range bannedBots {
			if strings.Contains(ua, bot) {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusForbidden)
				w.Write([]byte(`{"error":"Automated scraper detected. Access denied."}`))
				return
			}
		}

		next.ServeHTTP(w, r)
	})
}

// IP-based Rate Limiter
type rateLimitEntry struct {
	mu        sync.Mutex
	count     int
	resetTime time.Time
}

var (
	rateLimiterMap sync.Map
)

func init() {
	// Background sweeper: evict expired ipJail entries every 30 minutes
	go func() {
		ticker := time.NewTicker(30 * time.Minute)
		for range ticker.C {
			now := time.Now()
			ipJail.Range(func(key, value interface{}) bool {
				if expiry, ok := value.(time.Time); ok {
					if now.After(expiry) {
						ipJail.Delete(key)
					}
				}
				return true
			})
		}
	}()

	// Background sweeper: evict expired rate limiter entries every 10 minutes to prevent memory leak
	go func() {
		ticker := time.NewTicker(10 * time.Minute)
		for range ticker.C {
			now := time.Now()
			rateLimiterMap.Range(func(key, value interface{}) bool {
				entry := value.(*rateLimitEntry)
				entry.mu.Lock()
				expired := now.After(entry.resetTime)
				entry.mu.Unlock()
				if expired {
					rateLimiterMap.Delete(key)
				}
				return true
			})
		}
	}()

	// Background sweeper: clear uniqueIPStore every 24 hours to prevent memory leak
	go func() {
		ticker := time.NewTicker(24 * time.Hour)
		for range ticker.C {
			uniqueIPStore.Range(func(key, value interface{}) bool {
				uniqueIPStore.Delete(key)
				return true
			})
		}
	}()
}

func getClientIP(r *http.Request) string {
	// XFF полностью контролируется клиентом: первый элемент — классический вектор
	// спуфинга, обнуляющий rate limit и переполняющий map-ы уникальными ключами.
	// Доверяем последнему элементу, который дописывает наш edge-прокси (HF Spaces),
	// с обязательной валидацией, что это реально IP-адрес.
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		parts := strings.Split(xff, ",")
		if ip := strings.TrimSpace(parts[len(parts)-1]); ip != "" && net.ParseIP(ip) != nil {
			return ip
		}
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err == nil {
		return host
	}
	return r.RemoteAddr
}

func RateLimiterMiddleware(window time.Duration, maxRequests int) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			// Стриминг и прокси получают увеличенный бюджет вместо полного bypass:
			// неограниченный неаутентифицированный прокси — вектор выжигания egress.
			// ВАЖНО: локальная копия лимита — мутация захваченного maxRequests
			// росла экспоненциально на каждый прокси-запрос и была data race.
			limit := maxRequests
			if strings.HasPrefix(r.URL.Path, "/api/proxy") || strings.HasPrefix(r.URL.Path, "/api/stream") {
				limit *= 6
			}

			ip := getClientIP(r)
			now := time.Now()

			val, _ := rateLimiterMap.LoadOrStore(ip, &rateLimitEntry{count: 0, resetTime: now.Add(window)})
			entry := val.(*rateLimitEntry)

			entry.mu.Lock()
			if now.After(entry.resetTime) {
				entry.count = 1
				entry.resetTime = now.Add(window)
			} else {
				entry.count++
			}
			currentCount := entry.count
			entry.mu.Unlock()

			if currentCount > limit {
				w.Header().Set("Content-Type", "application/json")
				w.WriteHeader(http.StatusTooManyRequests)
				w.Write([]byte(`{"error":"Too many requests, please slow down"}`))
				return
			}

			next.ServeHTTP(w, r)
		})
	}
}

// Health Check Handler
func HealthHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(map[string]interface{}{
		"status": "ok",
		"time":   time.Now().Format(time.RFC3339),
	})
}

// Stats Handler (Protected with Bot Token or Secret Key)
func StatsHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	expectedToken := os.Getenv("BOT_TOKEN_MAIN")
	if expectedToken == "" {
		expectedToken = os.Getenv("BOT_TOKEN")
	}

	// Токен обязателен, принимается только в заголовке (в query он попадает в логи
	// прокси), сравнение — в constant-time против timing-атак. Раньше при незаданных
	// env-токенах эндпоинт (включая ?reset=true) был полностью открыт.
	authorized := false
	if expectedToken != "" {
		authHeader := r.Header.Get("Authorization")
		authorized = subtle.ConstantTimeCompare([]byte(authHeader), []byte("Bearer "+expectedToken)) == 1
	}
	if !authorized {
		w.WriteHeader(http.StatusUnauthorized)
		w.Write([]byte(`{"error":"Unauthorized"}`))
		return
	}

	metricsMutex.Lock()
	defer metricsMutex.Unlock()

	uptimeSec := (time.Now().UnixMilli() - GlobalMetrics.StartTime) / 1000
	stats := map[string]interface{}{
		"uptime_seconds": uptimeSec,
		"metrics":        GlobalMetrics,
	}

	if r.URL.Query().Get("reset") == "true" {
		atomic.StoreUint64(&GlobalMetrics.TotalRequests, 0)
		atomic.StoreUint64(&GlobalMetrics.SuccessfulRequests, 0)
		atomic.StoreUint64(&GlobalMetrics.UniqueIPs, 0)
		atomic.StoreUint64(&GlobalMetrics.Categories.Movies, 0)
		atomic.StoreUint64(&GlobalMetrics.Categories.Series, 0)
		atomic.StoreUint64(&GlobalMetrics.Categories.Radio, 0)
		atomic.StoreUint64(&GlobalMetrics.Categories.Music, 0)
		atomic.StoreUint64(&GlobalMetrics.Categories.Adult, 0)
		atomic.StoreUint64(&GlobalMetrics.Donors.LiftwRequests, 0)
		atomic.StoreUint64(&GlobalMetrics.Donors.LiftwFails, 0)
		atomic.StoreUint64(&GlobalMetrics.Errors.Total, 0)
		atomic.StoreUint64(&GlobalMetrics.Errors.RateLimits, 0)
		atomic.StoreUint64(&GlobalMetrics.Errors.NotFounds, 0)
		atomic.StoreUint64(&GlobalMetrics.Errors.Internal, 0)
		atomic.StoreUint64(&GlobalMetrics.Errors.DonorBans, 0)
		GlobalMetrics.RecentErrors = make([]RecentError, 0)

		// Clear unique IP map
		uniqueIPStore.Range(func(key, value interface{}) bool {
			uniqueIPStore.Delete(key)
			return true
		})
	}

	json.NewEncoder(w).Encode(stats)
}
