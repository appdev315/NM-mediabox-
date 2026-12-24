package streamer

import (
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"os"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"golang.org/x/sync/singleflight"
)

type tmdbCacheEntry struct {
	data       []byte
	statusCode int
	headers    http.Header
	expiry     time.Time
}

var (
	tmdbCache       sync.Map
	tmdbSingleGroup singleflight.Group
	tmdbApiKey      string
	tmdbApiKeyOnce  sync.Once
)

// getTMDBApiKey извлекает API-ключ из окружения; открытые строковые литералы исключены
func getTMDBApiKey() string {
	if k := os.Getenv("TMDB_API_KEY"); k != "" {
		return k
	}
	tmdbApiKeyOnce.Do(func() {
		log.Println("[WARN] TMDB_API_KEY environment variable is not configured")
	})
	return ""
}

const (
	tmdbCacheMaxEntries = 800
	tmdbCacheMaxBytes   = 64 << 20 // 64 MiB of cached bodies
)

// enforceTmdbCacheCap evicts soonest-to-expire entries until both the entry
// count and total cached bytes are within caps. TTL-only sweeping let the
// map grow unbounded between sweeps (one entry can hold up to 10 MiB).
func enforceTmdbCacheCap() {
	type item struct {
		key    interface{}
		expiry time.Time
		size   int
	}
	var items []item
	totalBytes := 0
	tmdbCache.Range(func(key, value interface{}) bool {
		if entry, ok := value.(tmdbCacheEntry); ok {
			items = append(items, item{key: key, expiry: entry.expiry, size: len(entry.data)})
			totalBytes += len(entry.data)
		}
		return true
	})
	if len(items) <= tmdbCacheMaxEntries && totalBytes <= tmdbCacheMaxBytes {
		return
	}
	sort.Slice(items, func(i, j int) bool { return items[i].expiry.Before(items[j].expiry) })
	for _, it := range items {
		if len(items) <= tmdbCacheMaxEntries && totalBytes <= tmdbCacheMaxBytes {
			break
		}
		tmdbCache.Delete(it.key)
		items = items[1:]
		totalBytes -= it.size
	}
}

func init() {
	// Background sweeper to remove expired TMDB cache entries every hour
	go func() {
		ticker := time.NewTicker(1 * time.Hour)
		for range ticker.C {
			now := time.Now()
			tmdbCache.Range(func(key, value interface{}) bool {
				if entry, ok := value.(tmdbCacheEntry); ok {
					if now.After(entry.expiry) {
						tmdbCache.Delete(key)
					}
				}
				return true
			})
			enforceTmdbCacheCap()
		}
	}()
}

func TMDBApiHandler(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Content-Type", "application/json")

	// Extract endpoint path after /api/tmdb/
	path := strings.TrimPrefix(r.URL.Path, "/api/tmdb/")
	if path == "" {
		http.Error(w, `{"error":"Endpoint required"}`, http.StatusBadRequest)
		return
	}

	targetUrl, err := url.Parse(fmt.Sprintf("https://api.themoviedb.org/3/%s", path))
	if err != nil {
		http.Error(w, `{"error":"Invalid URL"}`, http.StatusBadRequest)
		return
	}

	// Forward all query parameters
	queryParams := r.URL.Query()

	// Guard against oversized search queries or URL flooding (prevents HTTP 414 from TMDB)
	searchQuery := queryParams.Get("query")
	if utf8.RuneCountInString(searchQuery) > 150 || len(r.URL.RawQuery) > 2048 {
		w.WriteHeader(http.StatusOK)
		w.Write([]byte(`{"page":1,"results":[],"total_pages":0,"total_results":0}`))
		return
	}

	apiKey := getTMDBApiKey()
	if apiKey == "" {
		// Защита: отказ в обслуживании с кодом 503 при незаданном ключе во избежание спама апстрима
		http.Error(w, `{"error":"TMDB API key not configured"}`, http.StatusServiceUnavailable)
		return
	}
	queryParams.Set("api_key", apiKey)
	targetUrl.RawQuery = queryParams.Encode()

	cacheKey := targetUrl.String()

	// Check in-memory cache (0ms hit)
	if val, ok := tmdbCache.Load(cacheKey); ok {
		entry := val.(tmdbCacheEntry)
		if time.Now().Before(entry.expiry) {
			for k, vv := range entry.headers {
				for _, v := range vv {
					w.Header().Add(k, v)
				}
			}
			w.WriteHeader(entry.statusCode)
			w.Write(entry.data)
			return
		}
		tmdbCache.Delete(cacheKey)
	}

	// Singleflight: collapse duplicate concurrent requests for uncached endpoints
	val, fetchErr, _ := tmdbSingleGroup.Do(cacheKey, func() (interface{}, error) {
		// Re-check cache inside singleflight callback
		if cachedVal, ok := tmdbCache.Load(cacheKey); ok {
			entry := cachedVal.(tmdbCacheEntry)
			if time.Now().Before(entry.expiry) {
				return entry, nil
			}
		}

		// TTL: 2 hours for search endpoints, 24 hours for all other endpoints
		ttl := 24 * time.Hour
		if strings.Contains(r.URL.Path, "/search") {
			ttl = 2 * time.Hour
		}

		client := defaultClient
		var lastRes *http.Response
		var attemptErr error

		for attempt := 1; attempt <= 3; attempt++ {
			// Проверка отмены запроса клиентом: исключает утечку сокетов и паразитные ретраи
			if r.Context().Err() != nil {
				attemptErr = r.Context().Err()
				break
			}
			req, err := http.NewRequestWithContext(r.Context(), "GET", targetUrl.String(), nil)
			if err != nil {
				attemptErr = err
				break
			}
			req.Header.Set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) MediaBoxBackend/1.0")
			req.Header.Set("Accept", "application/json")

			res, err := client.Do(req)
			if err != nil {
				attemptErr = err
				log.Printf("[TMDB] Fetch attempt %d failed for %s: %v", attempt, path, err)
				if attempt < 3 {
					select {
					case <-time.After(time.Duration(attempt) * time.Second):
					case <-r.Context().Done():
						attemptErr = r.Context().Err()
						break
					}
				}
				continue
			}

			lastRes = res
			attemptErr = nil
			if res.StatusCode == 200 {
				break
			}

			log.Printf("[TMDB] Endpoint %s returned status %d", path, res.StatusCode)
			break
		}

		if attemptErr != nil || lastRes == nil {
			return nil, fmt.Errorf("TMDB fetch failed: %v", attemptErr)
		}
		defer lastRes.Body.Close()

		bodyBytes, err := io.ReadAll(io.LimitReader(lastRes.Body, 10<<20)) // 10 MB — защита от раздувания памяти
		if err != nil {
			return nil, fmt.Errorf("Failed to read response: %v", err)
		}

		entry := tmdbCacheEntry{
			data:       bodyBytes,
			statusCode: lastRes.StatusCode,
			headers:    lastRes.Header.Clone(),
			expiry:     time.Now().Add(ttl),
		}

		if lastRes.StatusCode == 200 {
			tmdbCache.Store(cacheKey, entry)
		}
		return entry, nil
	})

	if fetchErr != nil {
		log.Printf("[TMDB] Singleflight fetch error for %s: %v", path, fetchErr)
		http.Error(w, fmt.Sprintf(`{"error":%q}`, fetchErr.Error()), http.StatusInternalServerError)
		return
	}

	entry := val.(tmdbCacheEntry)
	for k, vv := range entry.headers {
		kLower := strings.ToLower(k)
		if kLower == "content-encoding" || kLower == "content-length" || kLower == "transfer-encoding" || kLower == "connection" || kLower == "server" {
			continue
		}
		for _, v := range vv {
			w.Header().Add(k, v)
		}
	}
	w.WriteHeader(entry.statusCode)
	w.Write(entry.data)
}

func ClearTMDBCache() {
	tmdbCache.Range(func(key, value interface{}) bool {
		tmdbCache.Delete(key)
		return true
	})
}
