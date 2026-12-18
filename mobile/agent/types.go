package main

type EnvVar struct {
	Key   string `json:"key"`
	Value string `json:"value"`
}

type PaasApp struct {
	ID             string   `json:"id"`
	Name           string   `json:"name"`
	Description    string   `json:"description"`
	Runtime        string   `json:"runtime"`
	Category       string   `json:"category"`
	Status         string   `json:"status"`
	RoutePath      string   `json:"routePath"`
	InternalPort   int      `json:"internalPort"`
	RamUsedMb      int      `json:"ramUsedMb"`
	RamLimitMb     int      `json:"ramLimitMb"`
	CpuPercent     float64  `json:"cpuPercent"`
	UptimeSeconds  int64    `json:"uptimeSeconds"`
	Websockets     bool     `json:"websockets"`
	StripPrefix    bool     `json:"stripPrefix,omitempty"`
	StartCommand   string   `json:"startCommand"`
	SourceType     string   `json:"sourceType"`
	SourceRef      string   `json:"sourceRef"`
	LastDeployedAt string   `json:"lastDeployedAt"`
	Env            []EnvVar `json:"env"`
}

type PersistedState struct {
	Version int       `json:"version"`
	Apps    []PaasApp `json:"apps"`
}

type BatteryMetrics struct {
	Percent        int      `json:"percent"`
	Status         string   `json:"status"`
	IsCharging     bool     `json:"isCharging"`
	PowerSource    string   `json:"powerSource,omitempty"`
	TemperatureC   *float64 `json:"temperatureC,omitempty"`
	EstimatedHours *float64 `json:"estimatedHours,omitempty"`
}

type SystemMetrics struct {
	Hostname         string          `json:"hostname"`
	OS               string          `json:"os"`
	Arch             string          `json:"arch"`
	FunnelBaseUrl    string          `json:"funnelBaseUrl"`
	CaddyVersion     string          `json:"caddyVersion"`
	TailscaleVersion string          `json:"tailscaleVersion"`
	TotalRamMb       int             `json:"totalRamMb"`
	OsBaseRamMb      int             `json:"osBaseRamMb"`
	UsedRamMb        int             `json:"usedRamMb"`
	SwapTotalMb      int             `json:"swapTotalMb"`
	SwapUsedMb       int             `json:"swapUsedMb"`
	CpuPercent       float64         `json:"cpuPercent"`
	DiskTotalGb      float64         `json:"diskTotalGb"`
	DiskFreeGb       float64         `json:"diskFreeGb"`
	LoadAvg          [3]float64      `json:"loadAvg"`
	Battery          *BatteryMetrics `json:"battery,omitempty"`
}

type DeployRequest struct {
	Name         string   `json:"name"`
	Runtime      string   `json:"runtime"`
	SourceType   string   `json:"sourceType"`
	RepoUrl      string   `json:"repoUrl,omitempty"`
	Branch       string   `json:"branch,omitempty"`
	BundleName   string   `json:"bundleName,omitempty"`
	RoutePath    string   `json:"routePath,omitempty"`
	StartCommand string   `json:"startCommand,omitempty"`
	RamLimitMb   int      `json:"ramLimitMb,omitempty"`
	Websockets   bool     `json:"websockets,omitempty"`
	StripPrefix  *bool    `json:"stripPrefix,omitempty"`
	Env          []EnvVar `json:"env,omitempty"`
}

type BundleInspectionResult struct {
	Name         string   `json:"name"`
	Runtime      string   `json:"runtime"`
	RoutePath    string   `json:"routePath"`
	StartCommand string   `json:"startCommand"`
	StripPrefix  bool     `json:"stripPrefix"`
	RamLimitMb   int      `json:"ramLimitMb"`
	Websockets   bool     `json:"websockets"`
	UsesBasePath bool     `json:"usesBasePath"`
	UsesPortEnv  bool     `json:"usesPortEnv"`
	Env          []EnvVar `json:"env"`
	Warnings     []string `json:"warnings"`
	Notes        []string `json:"notes"`
}
