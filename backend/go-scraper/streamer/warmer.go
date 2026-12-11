package streamer

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"
)

type TrendingItem struct {
	ID           int    `json:"id"`
	Title        string `json:"title"`
	Name         string `json:"name"`
	ReleaseDate  string `json:"release_date"`
	FirstAirDate string `json:"first_air_date"`
}

type TrendingResponse struct {
	Results []TrendingItem `json:"results"`
}

type warmItem struct {
	ID    int
	Title string
	Type  string // "movie" or "tv"
	Year  string
}

var (
	warmQueue []warmItem
	queueMu   sync.Mutex

	// Гард от наложения партий прогрева: новый тик не стартует, пока предыдущая
	// партия ещё обрабатывается (защита от накопления горутин).
	warmBatchMu       sync.Mutex
	warmBatchInFlight bool
)

func fetchTopTrending() []warmItem {
	var items []warmItem
	client := &http.Client{Timeout: 10 * time.Second}
	apiKey := getTMDBApiKey()

	// Fetch 100 movies (5 pages)
	for page := 1; page <= 5; page++ {
		url := fmt.Sprintf("https://api.themoviedb.org/3/trending/movie/day?api_key=%s&page=%d", apiKey, page)
		res, err := client.Get(url)
		if err != nil {
			log.Printf("[Warmer] Failed to fetch movie trending page %d: %v", page, err)
			continue
		}
		var resp TrendingResponse
		if err := json.NewDecoder(res.Body).Decode(&resp); err == nil {
			for _, it := range resp.Results {
				year := ""
				if it.ReleaseDate != "" {
					year = strings.Split(it.ReleaseDate, "-")[0]
				}
				title := it.Title
				if title == "" {
					title = it.Name
				}
				if title != "" {
					items = append(items, warmItem{
						ID:    it.ID,
						Title: title,
						Type:  "movie",
						Year:  year,
					})
				}
			}
		}
		res.Body.Close()
		time.Sleep(200 * time.Millisecond) // slight delay
	}

	// Fetch 100 series (5 pages)
	for page := 1; page <= 5; page++ {
		url := fmt.Sprintf("https://api.themoviedb.org/3/trending/tv/day?api_key=%s&page=%d", apiKey, page)
		res, err := client.Get(url)
		if err != nil {
			log.Printf("[Warmer] Failed to fetch tv trending page %d: %v", page, err)
			continue
		}
		var resp TrendingResponse
		if err := json.NewDecoder(res.Body).Decode(&resp); err == nil {
			for _, it := range resp.Results {
				year := ""
				if it.FirstAirDate != "" {
					year = strings.Split(it.FirstAirDate, "-")[0]
				}
				title := it.Name
				if title == "" {
					title = it.Title
				}
				if title != "" {
					items = append(items, warmItem{
						ID:    it.ID,
						Title: title,
						Type:  "series",
						Year:  year,
					})
				}
			}
		}
		res.Body.Close()
		time.Sleep(200 * time.Millisecond) // slight delay
	}

	log.Printf("[Warmer] Fetched %d items from TMDB trends to warm", len(items))
	return items
}

func StartCacheWarmer(ctx context.Context) {
	log.Println("[Warmer] Cache warmer service starting...")

	// Initial warm load
	go func() {
		// Wait a bit after app start to let it boot up
		select {
		case <-time.After(10 * time.Second):
			refreshTrendingQueue()
		case <-ctx.Done():
			return
		}
	}()

	// 24 hour ticker to reload trends from TMDB
	go func() {
		reloadTicker := time.NewTicker(24 * time.Hour)
		defer reloadTicker.Stop()
		for {
			select {
			case <-reloadTicker.C:
				refreshTrendingQueue()
			case <-ctx.Done():
				return
			}
		}
	}()

	// 2 minute ticker to process warm queue batches
	go func() {
		processTicker := time.NewTicker(2 * time.Minute)
		defer processTicker.Stop()
		for {
			select {
			case <-processTicker.C:
				processNextBatch(ctx)
			case <-ctx.Done():
				return
			}
		}
	}()
}

func refreshTrendingQueue() {
	items := fetchTopTrending()
	if len(items) == 0 {
		return
	}

	queueMu.Lock()
	warmQueue = items
	queueMu.Unlock()
	log.Printf("[Warmer] Queue refreshed with %d items.", len(items))
}

func processNextBatch(ctx context.Context) {
	queueMu.Lock()
	if len(warmQueue) == 0 {
		queueMu.Unlock()
		return
	}

	// Extract up to 5 movies and 5 series from the queue
	var batch []warmItem
	var remaining []warmItem

	moviesCount := 0
	seriesCount := 0

	for _, item := range warmQueue {
		if item.Type == "movie" && moviesCount < 5 {
			batch = append(batch, item)
			moviesCount++
		} else if item.Type == "series" && seriesCount < 5 {
			batch = append(batch, item)
			seriesCount++
		} else {
			remaining = append(remaining, item)
		}
	}

	// Move the processed batch items to the back of the queue so we loop in a circle!
	warmQueue = append(remaining, batch...)
	queueMu.Unlock()

	log.Printf("[Warmer] Processing batch of %d items (movies: %d, series: %d)", len(batch), moviesCount, seriesCount)

	// Process items sequentially with spacing to avoid DDoS.
	// inFlight-гард: при медленном ResolveLiftw партии не должны накладываться,
	// иначе горутины копятся каждые 2 минуты.
	warmBatchMu.Lock()
	if warmBatchInFlight {
		warmBatchMu.Unlock()
		return
	}
	warmBatchInFlight = true
	warmBatchMu.Unlock()
	go func() {
		defer func() {
			warmBatchMu.Lock()
			warmBatchInFlight = false
			warmBatchMu.Unlock()
		}()
		for _, item := range batch {
			select {
			case <-ctx.Done():
				log.Println("[Warmer] Context canceled, stopping batch warm.")
				return
			default:
			}

			canonicalType := "movie"
			if item.Type == "series" || item.Type == "tv" {
				canonicalType = "series"
			}
			tmdbKey := fmt.Sprintf("tmdb:%d:%s", item.ID, canonicalType)
			if val, ok := liftwCache.Load(tmdbKey); ok {
				if entry, isEntry := val.(cacheEntry); isEntry {
					if time.Now().Before(entry.exp) {
						// Fresh in cache, skip!
						continue
					}
				}
			}

			log.Printf("[Warmer] Warming cache for %s (%s, %s, ID: %d)...", item.Title, item.Year, item.Type, item.ID)
			_, err := ResolveLiftw(ctx, item.Title, item.Year, item.Type, strconv.Itoa(item.ID), "", "", "", false)
			if err != nil {
				log.Printf("[Warmer] Failed to warm %s: %v", item.Title, err)
			} else {
				log.Printf("[Warmer] Successfully warmed %s", item.Title)
			}

			// Wait 3 seconds to keep requests friendly, but cancelable
			select {
			case <-time.After(3 * time.Second):
			case <-ctx.Done():
				return
			}
		}
	}()
}
