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

func readAndroidBattery(ctx context.Context) *BatteryMetrics {
	cmd := exec.CommandContext(ctx, "dumpsys", "battery")
	out, err := cmd.Output()
	if err == nil {
		level := -1
		scale := 100
		statusCode := 0
		ac := false
		usb := false
		wireless := false
		var tempPtr *float64

		for _, line := range strings.Split(string(out), "\n") {
			trimmed := strings.TrimSpace(line)
			k, v, ok := strings.Cut(trimmed, ":")
			if !ok {
				continue
			}
			key := strings.TrimSpace(k)
			val := strings.TrimSpace(v)
			switch key {
			case "level":
				if n, err := strconv.Atoi(val); err == nil {
					level = n
				}
			case "scale":
				if n, err := strconv.Atoi(val); err == nil && n > 0 {
					scale = n
				}
			case "status":
				if n, err := strconv.Atoi(val); err == nil {
					statusCode = n
				}
			case "AC powered":
				ac = val == "true"
			case "USB powered":
				usb = val == "true"
			case "Wireless powered":
				wireless = val == "true"
			case "temperature":
				if n, err := strconv.Atoi(val); err == nil && n > 0 {
					c := math.Round(float64(n)) / 10.0
					tempPtr = &c
				}
			}
		}

		if level >= 0 {
			pct := min(100, max(0, (level*100)/scale))
			statusStr := "Unknown"
			switch statusCode {
			case 2:
				statusStr = "Charging"
			case 3:
				statusStr = "Discharging"
			case 4:
				statusStr = "Not charging"
			case 5:
				statusStr = "Full"
			}
			source := "Battery"
			if ac {
				source = "AC"
			} else if usb {
				source = "USB"
			} else if wireless {
				source = "Wireless"
			}
			isCharging := statusCode == 2 || (statusCode == 5 && (ac || usb || wireless))
			return &BatteryMetrics{
				Percent:      pct,
				Status:       statusStr,
				IsCharging:   isCharging,
				PowerSource:  source,
				TemperatureC: tempPtr,
			}
		}
	}

	// Sysfs fallback
	if rawCap, err := os.ReadFile("/sys/class/power_supply/battery/capacity"); err == nil {
		if pct, err := strconv.Atoi(strings.TrimSpace(string(rawCap))); err == nil {
			status := "Unknown"
			if rawSt, err := os.ReadFile("/sys/class/power_supply/battery/status"); err == nil {
				status = strings.TrimSpace(string(rawSt))
			}
			return &BatteryMetrics{
				Percent:    min(100, max(0, pct)),
				Status:     status,
				IsCharging: status == "Charging",
			}
		}
	}
	return nil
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
	battery := readAndroidBattery(ctx)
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
		Battery:          battery,
	}
}
