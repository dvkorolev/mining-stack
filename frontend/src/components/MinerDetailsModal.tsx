import React, { useState, useEffect } from 'react';
import {
  Dialog,
  DialogTitle,
  DialogContent,
  DialogActions,
  Button,
  Box,
  Typography,
  Grid,
  Card,
  CardContent,
  Chip,
  Table,
  TableBody,
  TableCell,
  TableContainer,
  TableHead,
  TableRow,
  Paper,
  Alert,
  IconButton,
  Tooltip,
  Tabs,
  Tab,
} from '@mui/material';
import CloseIcon from '@mui/icons-material/Close';
import RestartAltIcon from '@mui/icons-material/RestartAlt';
import { Line } from 'react-chartjs-2';
import { Chart, ChartOptions, LinearScale, LineElement, PointElement, Tooltip as ChartTooltip } from 'chart.js';
import { fetchMinerHistory, MinerHistoryPoint, MiningStatsResponse } from '../services/api';
import TelemetryNotice from './TelemetryNotice';

Chart.register(LinearScale, LineElement, PointElement, ChartTooltip);

interface MinerError {
  code: string;
  message: string;
  description: string;
  severity: 'critical' | 'warning' | 'info';
  timestamp: number;
  details?: Record<string, any>;
}

interface Miner {
  minerId: string;
  name: string;
  model: string;
  ip: string;
  status: 'online' | 'offline' | 'error';
  statusMessage?: string;
  lastSeen: Date;
  currentHashrate?: number;
  averageHashrate?: number;
  shares?: {
    accepted: number;
    rejected: number;
    rejectionRate?: number;
  };
  hardware?: {
    temperature?: number;
    fanSpeed?: number;
    powerUsage?: number;
  };
  uptime?: number;
  errors?: MinerError[];
  errorCount?: number;
  lastError?: MinerError;
}

interface MinerDetailsModalProps {
  open: boolean;
  miner: Miner | null;
  stats: MiningStatsResponse | null;
  onClose: () => void;
  onReboot?: (minerId: string, minerName: string) => void;
}

const MinerDetailsModal: React.FC<MinerDetailsModalProps> = ({
  open,
  miner,
  stats,
  onClose,
  onReboot,
}) => {
  const [tabValue, setTabValue] = useState(0);
  const [history, setHistory] = useState<MinerHistoryPoint[]>([]);
  const [historyError, setHistoryError] = useState(false);
  const ip = miner?.ip;
  const snapshot = stats?.timestamp;
  useEffect(() => {
    if (!open || tabValue !== 1 || !ip) return;
    const controller = new AbortController();
    setHistoryError(false);
    fetchMinerHistory(ip, Date.now(), controller.signal)
      .then(rows => {
        if (!controller.signal.aborted) setHistory(rows);
      })
      .catch(() => {
        if (!controller.signal.aborted) {
          setHistory([]);
          setHistoryError(true);
        }
      });
    return () => controller.abort();
  }, [ip, open, tabValue, snapshot]);

  if (!miner) return null;

  const getStatusColor = (status: string) => {
    switch (status) {
      case 'online':
        return 'success';
      case 'offline':
        return 'default';
      case 'error':
        return 'error';
      default:
        return 'default';
    }
  };

  const getSeverityColor = (severity: string) => {
    switch (severity) {
      case 'critical':
        return 'error';
      case 'warning':
        return 'warning';
      case 'info':
        return 'info';
      default:
        return 'default';
    }
  };

  const formatUptime = (seconds?: number) => {
    if (!seconds) return 'N/A';
    const days = Math.floor(seconds / 86400);
    const hours = Math.floor((seconds % 86400) / 3600);
    const minutes = Math.floor((seconds % 3600) / 60);
    return `${days}d ${hours}h ${minutes}m`;
  };

  // History is deduplicated and can have gaps. Plot actual observation
  // times without interpolating readings across outages.
  const chartData = (key: 'hashrate' | 'temperature', label: string, color: string) => ({
    datasets: [{
      label,
      data: history.map(row => ({ x: row.timestamp, y: row[key] })),
      backgroundColor: color,
      showLine: false,
    }],
  });
  const hashrateChartData = chartData('hashrate', 'Hashrate (TH/s)', 'rgb(75, 192, 192)');
  const temperatureChartData = chartData('temperature', 'Temperature (°C)', 'rgb(255, 99, 132)');
  const chartOptions: ChartOptions<'line'> = {
    responsive: true,
    maintainAspectRatio: false,
    plugins: {
      legend: { display: false },
      tooltip: {
        callbacks: {
          title: items => {
            const time = items[0]?.parsed.x;
            return time == null ? '' : new Date(time).toLocaleTimeString();
          },
        },
      },
    },
    scales: {
      x: {
        type: 'linear' as const,
        ticks: { callback: (v: string | number) => new Date(Number(v)).toLocaleTimeString() },
      },
    },
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      maxWidth="lg"
      fullWidth
      PaperProps={{
        sx: { minHeight: '80vh' },
      }}
    >
      <DialogTitle>
        <Box display="flex" justifyContent="space-between" alignItems="center">
          <Box>
            <Typography variant="h5" component="span">
              {miner.name}
            </Typography>
            <Chip
              label={miner.statusMessage || miner.status}
              color={getStatusColor(miner.status) as any}
              size="small"
              sx={{ ml: 2 }}
            />
          </Box>
          <Box>
            {onReboot && miner.status === 'online' && (
              <Tooltip title="Reboot Miner">
                <IconButton
                  onClick={() => onReboot(miner.minerId, miner.name)}
                  color="warning"
                  sx={{ mr: 1 }}
                >
                  <RestartAltIcon />
                </IconButton>
              </Tooltip>
            )}
            <IconButton onClick={onClose}>
              <CloseIcon />
            </IconButton>
          </Box>
        </Box>
        <Typography variant="body2" color="text.secondary">
          {miner.model} • {miner.ip}
        </Typography>
      </DialogTitle>

      {/* Tabs */}
      <Box sx={{ borderBottom: 1, borderColor: 'divider' }}>
        <Tabs value={tabValue} onChange={(e, newValue) => setTabValue(newValue)}>
          <Tab label="Overview" />
          <Tab label="Charts" />
        </Tabs>
      </Box>

      <DialogContent dividers>
        <TelemetryNotice stats={stats} />
        {tabValue === 1 && historyError && <Alert severity="warning">History could not be loaded.</Alert>}
        {/* Tab Panel 0: Overview */}
        {tabValue === 0 && (
        <Grid container spacing={3}>
          {/* Key Stats Cards */}
          <Grid item xs={12} md={3}>
            <Card>
              <CardContent>
                <Typography color="text.secondary" gutterBottom variant="body2">
                  Current Hashrate
                </Typography>
                <Typography variant="h5">
                  {miner.currentHashrate?.toFixed(2) || 'N/A'} TH/s
                </Typography>
              </CardContent>
            </Card>
          </Grid>
          <Grid item xs={12} md={3}>
            <Card>
              <CardContent>
                <Typography color="text.secondary" gutterBottom variant="body2">
                  Temperature
                </Typography>
                <Typography variant="h5">
                  {miner.hardware?.temperature?.toFixed(1) || 'N/A'}°C
                </Typography>
              </CardContent>
            </Card>
          </Grid>
          <Grid item xs={12} md={3}>
            <Card>
              <CardContent>
                <Typography color="text.secondary" gutterBottom variant="body2">
                  Power Usage
                </Typography>
                <Typography variant="h5">
                  {miner.hardware?.powerUsage?.toFixed(0) || 'N/A'}W
                </Typography>
              </CardContent>
            </Card>
          </Grid>
          <Grid item xs={12} md={3}>
            <Card>
              <CardContent>
                <Typography color="text.secondary" gutterBottom variant="body2">
                  Uptime
                </Typography>
                <Typography variant="h5">
                  {formatUptime(miner.uptime)}
                </Typography>
              </CardContent>
            </Card>
          </Grid>


          {/* Share Statistics */}
          {miner.shares && (
            <Grid item xs={12}>
              <Paper sx={{ p: 2 }}>
                <Typography variant="h6" gutterBottom>
                  Share Statistics
                </Typography>
                <Grid container spacing={2}>
                  <Grid item xs={4}>
                    <Typography color="text.secondary" variant="body2">
                      Accepted
                    </Typography>
                    <Typography variant="h6">
                      {miner.shares.accepted.toLocaleString()}
                    </Typography>
                  </Grid>
                  <Grid item xs={4}>
                    <Typography color="text.secondary" variant="body2">
                      Rejected
                    </Typography>
                    <Typography variant="h6">
                      {miner.shares.rejected.toLocaleString()}
                    </Typography>
                  </Grid>
                  <Grid item xs={4}>
                    <Typography color="text.secondary" variant="body2">
                      Rejection Rate
                    </Typography>
                    <Typography variant="h6">
                      {miner.shares.rejectionRate?.toFixed(2) || '0.00'}%
                    </Typography>
                  </Grid>
                </Grid>
              </Paper>
            </Grid>
          )}

          {/* Recent Errors */}
          {miner.errors && miner.errors.length > 0 && (
            <Grid item xs={12}>
              <Paper sx={{ p: 2 }}>
                <Typography variant="h6" gutterBottom>
                  Recent Errors ({miner.errors.length})
                </Typography>
                <TableContainer>
                  <Table size="small">
                    <TableHead>
                      <TableRow>
                        <TableCell>Time</TableCell>
                        <TableCell>Severity</TableCell>
                        <TableCell>Message</TableCell>
                        <TableCell>Description</TableCell>
                      </TableRow>
                    </TableHead>
                    <TableBody>
                      {miner.errors.slice(0, 10).map((error, index) => (
                        <TableRow key={index}>
                          <TableCell>
                            {new Date(error.timestamp).toLocaleString()}
                          </TableCell>
                          <TableCell>
                            <Chip
                              label={error.severity}
                              color={getSeverityColor(error.severity) as any}
                              size="small"
                            />
                          </TableCell>
                          <TableCell>{error.message}</TableCell>
                          <TableCell>{error.description}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </TableContainer>
              </Paper>
            </Grid>
          )}
        </Grid>
        )}

        {/* Tab Panel 1: Charts */}
        {tabValue === 1 && (
        <Grid container spacing={3}>
          <Grid item xs={12} md={6}>
            <Paper sx={{ p: 2 }}>
              <Typography variant="h6" gutterBottom>
                Hashrate (Last Hour)
              </Typography>
              <Box sx={{ height: 300 }}>
                {history.length > 0 ? (
                  <Line data={hashrateChartData} options={chartOptions} />
                ) : (
                  <Box display="flex" alignItems="center" justifyContent="center" height="100%">
                    <Typography color="text.secondary">No data available</Typography>
                  </Box>
                )}
              </Box>
            </Paper>
          </Grid>
          <Grid item xs={12} md={6}>
            <Paper sx={{ p: 2 }}>
              <Typography variant="h6" gutterBottom>
                Temperature (Last Hour)
              </Typography>
              <Box sx={{ height: 300 }}>
                {history.length > 0 ? (
                  <Line data={temperatureChartData} options={chartOptions} />
                ) : (
                  <Box display="flex" alignItems="center" justifyContent="center" height="100%">
                    <Typography color="text.secondary">No data available</Typography>
                  </Box>
                )}
              </Box>
            </Paper>
          </Grid>
        </Grid>
        )}

        {/* Pool Configuration tab removed - pools synced from hardware only */}
      </DialogContent>

      <DialogActions>
        <Button onClick={onClose}>Close</Button>
      </DialogActions>
    </Dialog>
  );
};

export default MinerDetailsModal;
