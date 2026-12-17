package main

import (
	"context"
	"fmt"
	"math"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

type cpuSnapshot struct {
	idle  uint64
	total uint64
}

var (
	cpuMu   sync.Mutex
	prevCPU cpuSnapshot
)

func readAndroidProp(ctx context.Context, prop string) string {
	cmd := exec.CommandContext(ctx, "getprop", prop)
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func readMemInfo() (totalMb, usedMb, swapTotalMb, swapUsedMb int) {
	raw, err := os.ReadFile("/proc/meminfo")
	if err != nil {
		return 0, 0, 0, 0
	}
	vals := make(map[string]int64)
	for _, line := range strings.Split(string(raw), "\n") {
		fields := strings.Fields(line)
		if len(fields) < 2 {
			continue
		}
		key := strings.TrimSuffix(fields[0], ":")
		num, err := strconv.ParseInt(fields[1], 10, 64)
		if err == nil {
			vals[key] = num
		}
	}

	memTotalKb := vals["MemTotal"]
	memAvailKb, ok := vals["MemAvailable"]
	if !ok {
		memAvailKb = vals["MemFree"] + vals["Buffers"] + vals["Cached"]
	}
	swapTotalKb := vals["SwapTotal"]
	swapFreeKb := vals["SwapFree"]

	totalMb = int(math.Round(float64(memTotalKb) / 1024.0))
	usedMb = max(0, int(math.Round(float64(memTotalKb-memAvailKb)/1024.0)))
	swapTotalMb = int(math.Round(float64(swapTotalKb) / 1024.0))
	swapUsedMb = max(0, int(math.Round(float64(swapTotalKb-swapFreeKb)/1024.0)))
	return totalMb, usedMb, swapTotalMb, swapUsedMb
}

func sampleCPUPercent() float64 {
	raw, err := os.ReadFile("/proc/stat")
	if err != nil {
		return 0
	}
	for _, line := range strings.Split(string(raw), "\n") {
		if !strings.HasPrefix(line, "cpu ") {
			continue
		}
		fields := strings.Fields(line)
		if len(fields) < 5 {
			return 0
		}
		var total, idle uint64
		for i, f := range fields[1:] {
			v, err := strconv.ParseUint(f, 10, 64)
			if err != nil {
				continue
			}
			total += v
			if i == 3 || i == 4 {
				idle += v
			}
		}

		cpuMu.Lock()
		prev := prevCPU
		prevCPU = cpuSnapshot{idle: idle, total: total}
		cpuMu.Unlock()

		if prev.total == 0 || total <= prev.total {
			return 0
		}
		idleDiff := float64(idle - prev.idle)
		totalDiff := float64(total - prev.total)
		pct := (1.0 - idleDiff/totalDiff) * 100.0
		if pct < 0 {
			pct = 0
		}
		if pct > 100 {
			pct = 100
		}
		return math.Round(pct*10) / 10
	}
	return 0
}

func readLoadAvg() [3]float64 {
	raw, err := os.ReadFile("/proc/loadavg")
	if err != nil {
		return [3]float64{0, 0, 0}
	}
	fields := strings.Fields(string(raw))
	var out [3]float64
	for i := 0; i < 3 && i < len(fields); i++ {
		if v, err := strconv.ParseFloat(fields[i], 64); err == nil {
			out[i] = math.Round(v*100) / 100
		}
	}
	return out
}

func readDiskStats(targetPath string) (totalGb, freeGb float64) {
	var stat syscall.Statfs_t
	if err := syscall.Statfs(targetPath, &stat); err != nil {
		return 0, 0
	}
	bsize := uint64(stat.Bsize)
	totalBytes := stat.Blocks * bsize
	availBytes := stat.Bavail * bsize
	gb := float64(1024 * 1024 * 1024)
	totalGb = math.Round((float64(totalBytes)/gb)*10) / 10
	freeGb = math.Round((float64(availBytes)/gb)*10) / 10
	return totalGb, freeGb
}

func collectSystemMetrics(workDir, baseURL, tsMode string, apps []PaasApp) SystemMetrics {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	model := readAndroidProp(ctx, "ro.product.model")
	release := readAndroidProp(ctx, "ro.build.version.release")
	hostname, _ := os.Hostname()
	if model != "" {
		hostname = model
	} else if hostname == "" {
		hostname = "android-node"
	}

	osLabel := "Android"
	if release != "" {
		osLabel = fmt.Sprintf("Android %s", release)
	}

	totalRam, usedRam, swapTotal, swapUsed := readMemInfo()
	diskTotal, diskFree := readDiskStats(workDir)
	appsRam := 0
	for _, app := range apps {
		if app.Status == "Running" {
			appsRam += app.RamUsedMb
		}
	}

	tsVersion := "Local USB (ADB)"
	if tsMode == "funnel" {
		tsVersion = "tsnet Funnel"
	} else if tsMode == "tailscale" {
		tsVersion = "tsnet Tailnet"
	}

	return SystemMetrics{
		Hostname:         hostname,
		OS:               osLabel,
		Arch:             fmt.Sprintf("%s · %d vCPU", runtime.GOARCH, runtime.NumCPU()),
		FunnelBaseUrl:    baseURL,
		CaddyVersion:     "Built-in Go Proxy",
		TailscaleVersion: tsVersion,
		TotalRamMb:       totalRam,
		OsBaseRamMb:      max(0, usedRam-appsRam),
		UsedRamMb:        usedRam,
		SwapTotalMb:      swapTotal,
		SwapUsedMb:       swapUsed,
		CpuPercent:       sampleCPUPercent(),
		DiskTotalGb:      diskTotal,
		DiskFreeGb:       diskFree,
		LoadAvg:          readLoadAvg(),
	}
}
