'use client';

import React, { useState, useEffect, useCallback, useMemo, useRef, Suspense } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { motion } from 'framer-motion';
import circle from '@turf/circle';
import { MapView } from '@/components/Map';
import { PlantingDetail, PlantingUnitProps } from '@/components/PlantingDetail/PlantingDetail';
import { Search } from '@/components/Sidebar/Search';
import styles from './planting.module.css';
import { uehisClient } from '@/lib/api/client';
import { recordActivity } from '@/lib/api/activity';
import { createClient } from '@/lib/supabase/client';

interface ScenarioItem {
  id: string;
  scenario_id: string;
  name: string;
  total_selected?: number;
}

interface FilteredSummary {
  total_units: number;
  total_candidate_areas?: number;
  mean_uehi: number | null;
  risk_distribution?: Record<string, number>;
  class_distribution?: Record<string, number>;
}

interface FilteredData {
  geojson: GeoJSON.FeatureCollection | null;
  summary: FilteredSummary;
}

interface SearchLocation {
  lat: number;
  lng: number;
  name: string;
  type: string;
  inCoverage?: boolean;
}

const PLANTING_RADIUS_OPTIONS = [
  { label: '500 m', areaLabel: '0.79 km²', value: 500 },
  { label: '1 km', areaLabel: '3.14 km²', value: 1000 },
  { label: '2 km', areaLabel: '12.57 km²', value: 2000 },
  { label: '5 km', areaLabel: '78.54 km²', value: 5000 },
] as const;

const INITIAL_CENTER: [number, number] = [73.8586, 18.5500];

function buildCircleGeometry(lat: number, lng: number, radiusMeters: number): GeoJSON.Polygon {
  return circle([lng, lat], radiusMeters / 1000, { units: 'kilometers', steps: 64 }).geometry;
}

function formatCandidateClass(raw?: string | null): string {
  if (!raw || raw === 'unknown') return 'Open space';
  if (raw.includes('public_like')) return 'Public-like open space';
  if (raw.includes('context_dependent')) return 'Context-dependent';
  if (raw.includes('other_open_space')) return 'Other open space';
  return raw;
}

function latLonToUtm43n(lat: number, lon: number) {
  const a = 6378137;
  const eccSquared = 0.00669438;
  const k0 = 0.9996;
  const latRad = (lat * Math.PI) / 180;
  const lonRad = (lon * Math.PI) / 180;
  const zoneNumber = Math.floor((lon + 180) / 6) + 1;
  const centralMeridianRad = (((zoneNumber - 1) * 6 - 180 + 3) * Math.PI) / 180;
  const N = a / Math.sqrt(1 - eccSquared * Math.sin(latRad) * Math.sin(latRad));
  const T = Math.tan(latRad) * Math.tan(latRad);
  const C = (eccSquared / (1 - eccSquared)) * Math.cos(latRad) * Math.cos(latRad);
  const A = Math.cos(latRad) * (lonRad - centralMeridianRad);
  const M =
    a *
    ((1 - eccSquared / 4 - (3 * eccSquared ** 2) / 64 - (5 * eccSquared ** 3) / 256) * latRad -
      ((3 * eccSquared) / 8 + (3 * eccSquared ** 2) / 32 + (45 * eccSquared ** 3) / 1024) * Math.sin(2 * latRad) +
      ((15 * eccSquared ** 2) / 256 + (45 * eccSquared ** 3) / 1024) * Math.sin(4 * latRad) -
      ((35 * eccSquared ** 3) / 3072) * Math.sin(6 * latRad));
  const easting =
    k0 * N * (A + ((1 - T + C) * A ** 3) / 6 + ((5 - 18 * T + T * T + 72 * C - 58 * eccSquared) * A ** 5) / 120) +
    500000;
  const northing =
    k0 *
    (M +
      N *
        Math.tan(latRad) *
        (A ** 2 / 2 + ((5 - T + 9 * C + 4 * C * C) * A ** 4) / 24 + ((61 - 58 * T + T * T + 600 * C - 330 * eccSquared) * A ** 6) / 720));
  return { easting, northing, zoneNumber };
}

function PlantingPageContent() {
  const [authStatus, setAuthStatus] = useState<'loading' | 'authorized' | 'denied'>('loading');
  const router = useRouter();
  const searchParams = useSearchParams();

  const [scenarios, setScenarios] = useState<ScenarioItem[]>([]);
  const [selectedScenarioId, setSelectedScenarioId] = useState<string | null>(null);
  const [selectedUnit, setSelectedUnit] = useState<PlantingUnitProps | null>(null);

  const [studyAreaGeometry, setStudyAreaGeometry] = useState<GeoJSON.Geometry | GeoJSON.Feature | GeoJSON.FeatureCollection | null>(null);
  const [filteredData, setFilteredData] = useState<FilteredData | null>(null);
  const [isFiltering, setIsFiltering] = useState(false);
  const [filterError, setFilterError] = useState<string | null>(null);

  const [searchResult, setSearchResult] = useState<SearchLocation | null>(null);
  const [selectedRadius, setSelectedRadius] = useState<number>(2000);
  const [resultsOpen, setResultsOpen] = useState<boolean>(true);
  const [searchClearSignal, setSearchClearSignal] = useState<number>(0);

  const filterAbortRef = useRef<AbortController | null>(null);
  const filterSeqRef = useRef<number>(0);
  const urlAppliedKeyRef = useRef<string | null>(null);

  useEffect(() => {
    let isMounted = true;

    async function checkAuthAndLoad() {
      try {
        const supabase = createClient();
        const { data: { user } } = await supabase.auth.getUser();

        if (!user) {
          if (isMounted) {
            setAuthStatus('denied');
            router.replace('/login?next=/planting');
          }
          return;
        }

        const { data: role, error: roleError } = await supabase.rpc('get_my_role');
        if (roleError || !['admin', 'researcher'].includes(role)) {
          if (isMounted) {
            setAuthStatus('denied');
          }
          return;
        }

        if (!isMounted) return;
        setAuthStatus('authorized');

        const data = await uehisClient.planting.getScenarios();
        const resp = data as { scenarios?: ScenarioItem[] };
        const filtered = resp?.scenarios
          ? resp.scenarios.filter((s: ScenarioItem) => ['100k', '250k', '500k'].includes(s.id))
          : [];
        if (isMounted) {
          setScenarios(filtered);
          if (filtered.length > 0) {
            const s100k = filtered.find((s: ScenarioItem) => s.id === '100k');
            setSelectedScenarioId(s100k ? s100k.scenario_id : filtered[0].scenario_id);
          }
        }
      } catch (err) {
        console.error('Failed to verify planting authorization:', err);
        if (isMounted) {
          setAuthStatus('denied');
        }
      }
    }

    checkAuthAndLoad();

    return () => {
      isMounted = false;
      filterAbortRef.current?.abort();
    };
  }, [router]);

  const selectedScenarioData = useMemo(() => {
    if (!selectedScenarioId || scenarios.length === 0) return null;
    return scenarios.find(s => s.scenario_id === selectedScenarioId) || null;
  }, [scenarios, selectedScenarioId]);

  const runSpatialFilter = useCallback(
    async (
      scenarioId: string,
      geometry: GeoJSON.Geometry | GeoJSON.Feature | GeoJSON.FeatureCollection,
      onCompleted?: (data: FilteredData) => void
    ) => {
      filterAbortRef.current?.abort();
      const controller = new AbortController();
      filterAbortRef.current = controller;
      const seq = ++filterSeqRef.current;

      setStudyAreaGeometry(geometry);
      setFilteredData(null);
      setFilterError(null);
      setIsFiltering(true);
      setResultsOpen(true);

      try {
        const data = (await uehisClient.planting.filterUnits(scenarioId, geometry, {
          signal: controller.signal,
        })) as FilteredData;

        if (seq === filterSeqRef.current) {
          setFilteredData(data);
          onCompleted?.(data);
        }
      } catch (err: unknown) {
        if (err instanceof Error && err.name === 'AbortError') {
          return;
        }
        console.error('Failed to filter planting units:', err);
        if (seq === filterSeqRef.current) {
          setFilteredData(null);
          setFilterError('Failed to filter planting units for this extent.');
        }
      } finally {
        if (seq === filterSeqRef.current) {
          setIsFiltering(false);
        }
      }
    },
    []
  );

  // Synchronize from URL search parameters (e.g. redirected from /explore candidate block click)
  useEffect(() => {
    const latParam = searchParams.get('lat');
    const lngParam = searchParams.get('lng');
    const nameParam = searchParams.get('name');
    const radiusParam = searchParams.get('radius');

    if (!latParam || !lngParam || authStatus !== 'authorized' || !selectedScenarioId) {
      return;
    }

    const urlKey = `${latParam}_${lngParam}_${nameParam || ''}_${radiusParam || ''}`;
    if (urlAppliedKeyRef.current === urlKey) {
      return;
    }

    const lat = parseFloat(latParam);
    const lng = parseFloat(lngParam);
    if (Number.isNaN(lat) || Number.isNaN(lng)) {
      return;
    }

    urlAppliedKeyRef.current = urlKey;
    const parsedRadius = radiusParam ? parseInt(radiusParam, 10) : 2000;
    const validRadius = PLANTING_RADIUS_OPTIONS.some(r => r.value === parsedRadius) ? parsedRadius : 2000;
    const loc: SearchLocation = {
      lat,
      lng,
      name: nameParam || 'Searched Extent',
      type: 'Locality',
      inCoverage: true,
    };
    const circleGeom = buildCircleGeometry(lat, lng, validRadius);

    queueMicrotask(() => {
      setSelectedRadius(validRadius);
      setSearchResult(loc);
      runSpatialFilter(selectedScenarioId, circleGeom);
    });
  }, [searchParams, selectedScenarioId, authStatus, runSpatialFilter]);

  const handlePlantingUnitClick = useCallback(async (unit: PlantingUnitProps) => {
    setSelectedUnit({
      ...unit,
      loading: true,
      error: null,
    });

    const lookupId = unit.unitUuid || unit.id;
    if (lookupId && lookupId !== 'Unknown') {
      try {
        const detail = await uehisClient.planting.getUnitDetail(lookupId);
        if (detail && detail.properties) {
          const p = detail.properties;
          let oppClass = p.opportunity_class || p.candidate_class || null;
          if (oppClass && typeof oppClass === 'string') {
            if (oppClass.includes('public_like')) oppClass = 'Public-like open space';
            else if (oppClass.includes('context_dependent')) oppClass = 'Context-dependent';
            else if (oppClass.includes('other_open_space')) oppClass = 'Other open space';
          }

          recordActivity({
            activity_type: 'viewed_planting_opportunity',
            category: 'planting',
            action_type: 'viewed',
            title: `Inspected Planting Unit ${lookupId}`,
            description: `Opportunity Class: ${oppClass ?? 'Open space'} · Parent Block: ${p.parent_block_id ?? 'N/A'}`,
            entity_type: 'planting_unit',
            entity_id: lookupId,
            metadata: {
              unit_id: lookupId,
              opportunity_class: oppClass ?? undefined,
              parent_block_id: p.parent_block_id,
              reopen_url: '/planting',
            },
          });

          setSelectedUnit(prev => {
            if (!prev) return null;
            const currentId = prev.unitUuid || prev.id;
            const resId = detail.unit_id || p.planting_unit_id;
            if (currentId && resId && currentId !== resId && currentId !== p.planting_unit_id) {
              return prev;
            }

            return {
              ...prev,
              id: p.planting_unit_id || detail.unit_id || prev.id,
              unitUuid: detail.unit_id,
              parentBlockId: p.parent_block_id ?? prev.parentBlockId,
              opportunityClass: oppClass ?? (prev.opportunityClass && prev.opportunityClass !== 'Unknown' ? prev.opportunityClass : 'Not available'),
              uehi: p.uehi_score !== undefined && p.uehi_score !== null ? Number(p.uehi_score) : null,
              riskLevel: p.risk_level ?? null,
              waterDistance:
                p.distance_to_water_m !== undefined && p.distance_to_water_m !== null
                  ? Math.round(Number(p.distance_to_water_m) * 10) / 10
                  : null,
              ownershipStatus: p.ownership_status ?? 'Verification required',
              utilityStatus: p.utility_status ?? 'Verification required',
              permissionStatus: p.planting_permission_status ?? 'Verification required',
              carbonAssumption: p.scenario_carbon_per_mature_tree
                ? `${p.scenario_carbon_per_mature_tree} t CO₂e/tree`
                : prev.carbonAssumption || '0.5 t CO₂e/tree',
              loading: false,
              error: null,
            };
          });
        }
      } catch (err: unknown) {
        console.error('Failed to fetch planting unit detail:', err);
        const errMessage = err instanceof Error ? err.message : 'Authentication required to inspect unit records';
        setSelectedUnit(prev => (prev ? { ...prev, loading: false, error: errMessage } : null));
      }
    } else {
      setSelectedUnit(prev => (prev ? { ...prev, loading: false } : null));
    }
  }, []);

  const handleCloseDetail = useCallback(() => {
    setSelectedUnit(null);
  }, []);

  // Custom drawn polygon analysis (clears any previous locality search circle)
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const handleAnalyzeStudyArea = useCallback(
    async (geometry: GeoJSON.Geometry | GeoJSON.Feature, _name?: string, _type?: string) => {
      if (!selectedScenarioId) return;
      const rawGeometry =
        geometry && geometry.type === 'Feature' && geometry.geometry ? geometry.geometry : geometry;
      setSelectedUnit(null);
      setSearchResult(null);
      await runSpatialFilter(selectedScenarioId, rawGeometry);
    },
    [selectedScenarioId, runSpatialFilter]
  );

  // Locality search selection -> applies circular buffer using selectedRadius
  const handleLocationSelect = useCallback(
    async (location: SearchLocation) => {
      setSelectedUnit(null);
      setSearchResult(location);

      if (!selectedScenarioId) return;
      const circleGeom = buildCircleGeometry(location.lat, location.lng, selectedRadius);
      await runSpatialFilter(selectedScenarioId, circleGeom, () => {
        recordActivity({
          activity_type: 'analyzed_study_area',
          category: 'planting',
          action_type: 'analyzed',
          title: `Filtered Planting Units at ${location.name}`,
          description: `Identified candidate units within ${selectedRadius}m radius for scenario ${selectedScenarioId}.`,
          entity_type: 'study_area',
          entity_id: location.name,
          metadata: {
            scenario_id: selectedScenarioId,
            lat: location.lat,
            lng: location.lng,
            radius: selectedRadius,
          },
        });
      });
    },
    [selectedScenarioId, selectedRadius, runSpatialFilter]
  );

  // Dynamic radius switch -> preserves locality and recalculates circular buffer
  const handleRadiusChange = useCallback(
    async (newRadius: number) => {
      setSelectedRadius(newRadius);
      if (!searchResult || !selectedScenarioId) {
        return;
      }

      setSelectedUnit(null);
      const circleGeom = buildCircleGeometry(searchResult.lat, searchResult.lng, newRadius);
      await runSpatialFilter(selectedScenarioId, circleGeom);
    },
    [searchResult, selectedScenarioId, runSpatialFilter]
  );

  // Scenario scale switch -> preserves active locality/radius or custom polygon
  const handleScenarioChange = useCallback(
    async (newScenarioId: string) => {
      setSelectedScenarioId(newScenarioId);
      setSelectedUnit(null);

      if (studyAreaGeometry && newScenarioId) {
        await runSpatialFilter(newScenarioId, studyAreaGeometry);
      } else {
        setFilteredData(null);
      }
    },
    [studyAreaGeometry, runSpatialFilter]
  );

  const handleClearArea = useCallback(() => {
    filterAbortRef.current?.abort();
    filterSeqRef.current += 1;
    setStudyAreaGeometry(null);
    setFilteredData(null);
    setFilterError(null);
    setIsFiltering(false);
    setSearchResult(null);
    setSelectedUnit(null);
    setSearchClearSignal(prev => prev + 1);
  }, []);

  const handleBlockClick = useCallback(() => {}, []);

  const handleSelectUnitFromList = useCallback(
    (feature: GeoJSON.Feature) => {
      if (!feature.geometry || feature.geometry.type !== 'Point') return;
      const [lng, lat] = feature.geometry.coordinates;
      const p = (feature.properties || {}) as Record<string, unknown>;
      const utm = latLonToUtm43n(lat, lng);
      const bx = Math.floor(utm.easting / 250) * 250;
      const by = Math.floor(utm.northing / 250) * 250;
      const unitId = String(p.planting_unit_id || feature.id || 'Unknown');

      handlePlantingUnitClick({
        id: unitId,
        unitUuid: /^[0-9a-f-]{36}$/i.test(unitId) ? unitId : undefined,
        parentBlockId: `PN_${bx}_${by}`,
        lat,
        lng,
        easting: utm.easting,
        northing: utm.northing,
        zone: utm.zoneNumber,
        scenario: selectedScenarioData ? selectedScenarioData.name : 'Unknown',
        opportunityClass: String(p.candidate_class || 'Unknown'),
        uehi: p.uehi_score !== undefined && p.uehi_score !== null ? Number(p.uehi_score) : null,
        riskLevel: p.risk_level ? String(p.risk_level) : null,
        waterDistance: null,
        ownershipStatus: String(p.ownership_status || 'Verification required'),
        utilityStatus: String(p.utility_status || 'Verification required'),
        permissionStatus: String(p.permission_status || 'Verification required'),
        carbonAssumption: '0.5 t CO₂e/tree',
      });
    },
    [handlePlantingUnitClick, selectedScenarioData]
  );

  const plantingConfig = useMemo(
    () => ({
      showAreas: false,
      showUnits: true,
      scenarioId: selectedScenarioId,
      scenarioName: selectedScenarioData ? selectedScenarioData.name : 'Unknown',
      filteredGeoJson: filteredData ? filteredData.geojson : null,
      hasActiveFilter: Boolean(studyAreaGeometry || isFiltering),
      isFiltering,
    }),
    [selectedScenarioId, selectedScenarioData, filteredData, studyAreaGeometry, isFiltering]
  );

  const activeRadiusOption = useMemo(
    () => PLANTING_RADIUS_OPTIONS.find(r => r.value === selectedRadius) || PLANTING_RADIUS_OPTIONS[2],
    [selectedRadius]
  );

  const previewFeatures = useMemo(() => {
    const features = filteredData?.geojson?.features || [];
    return features.slice(0, 60);
  }, [filteredData]);

  if (authStatus === 'loading') {
    return (
      <div className={styles.authContainer}>
        <div className={styles.authCard}>
          <div className={styles.authKicker}>CREDENTIAL VERIFICATION // PROTOCOL EPSG:32643</div>
          <h2 className={styles.authTitle}>Authenticating Access...</h2>
          <p className={styles.authSubtitle}>
            Verifying institutional researcher or administrator clearance for candidate planting units.
          </p>
        </div>
      </div>
    );
  }

  if (authStatus === 'denied') {
    return (
      <div className={styles.authContainer}>
        <div className={styles.authCard}>
          <div className={styles.authKicker} style={{ color: 'var(--risk-critical)' }}>
            RESTRICTED ACCESS // 403 FORBIDDEN
          </div>
          <h2 className={styles.authTitle}>Institutional Authorization Required</h2>
          <p className={styles.authSubtitle}>
            Detailed candidate planting opportunities and precise spatial coordinates are restricted to authenticated personnel with researcher or administrator privileges.
          </p>
          <div className={styles.authActions}>
            <Link href="/explore" className={styles.authPrimaryBtn}>
              Return to GIS Workspace
            </Link>
            <Link href="/login?next=/planting" className={styles.authSecondaryBtn}>
              Sign In with Authorized Credentials
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className={styles.container}>
      {/* Telemetry Bar */}
      <div className={styles.telemetryBar}>
        <div className={styles.telemetryLeft}>
          <span className={styles.telemetryPulse}></span>
          <span>LAYER: PUNE EPSG:32643 · 250m RESOLUTION</span>
        </div>
        <div className={styles.telemetryRight}>
          <span>MIN SPACING: ≥10m</span>
          <span>|</span>
          <span style={{ color: 'var(--primary)', fontWeight: 600 }}>100K / 250K / 500K SCENARIO MODEL</span>
        </div>
      </div>

      <header className={styles.header} data-testid="planting-header">
        <div className={styles.titleArea}>
          <div className={styles.kicker}>Phase 5 Intervention Modeling</div>
          <h1 className={styles.title}>Candidate Planting Opportunities</h1>
        </div>

        <div className={styles.controlsArea}>
          {/* Location Search + Dynamic Radius Selector */}
          <div className={styles.searchRadiusGroup}>
            <div className={styles.searchBoxWrap}>
              <Search
                placeholder="Search locality in Pune to filter units..."
                onLocationSelect={handleLocationSelect}
                clearSignal={searchClearSignal}
              />
            </div>

            <div className={styles.radiusSelector} data-testid="planting-radius-selector" role="group" aria-label="Search radius">
              <span className={styles.selectLabel}>Radius</span>
              <div className={styles.radiusButtons}>
                {PLANTING_RADIUS_OPTIONS.map(opt => {
                  const isActive = selectedRadius === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      data-testid={`radius-option-${opt.value}`}
                      data-radius={opt.value}
                      aria-pressed={isActive}
                      onClick={() => handleRadiusChange(opt.value)}
                      className={`${styles.radiusBtn} ${isActive ? styles.radiusBtnActive : ''}`}
                      title={`${opt.label} (${opt.areaLabel})`}
                    >
                      <span>{opt.label}</span>
                      <span className={styles.radiusArea}>{opt.areaLabel}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </div>

          <div className={styles.scenarioSelector}>
            <label className={styles.selectLabel} htmlFor="scenario-scale-select">Scenario Scale</label>
            <select
              id="scenario-scale-select"
              data-testid="scenario-scale-select"
              className={styles.select}
              value={selectedScenarioId || ''}
              onChange={e => handleScenarioChange(e.target.value)}
            >
              {scenarios.map(s => {
                const label = s.total_selected
                  ? `${s.name} (${s.total_selected.toLocaleString()} units)`
                  : s.name;
                return (
                  <option key={s.id} value={s.scenario_id}>{label}</option>
                );
              })}
            </select>
          </div>

          {selectedScenarioData && !studyAreaGeometry && !isFiltering && (
            <motion.div
              className={styles.metrics}
              initial={{ opacity: 0, y: -6 }}
              animate={{ opacity: 1, y: 0 }}
              key={selectedScenarioId}
            >
              <div className={styles.metric}>
                <span className={styles.metricLabel}>Total Target Units</span>
                <span className={styles.metricVal}>{(selectedScenarioData.total_selected ?? 0).toLocaleString()}</span>
              </div>
              <div className={styles.metric}>
                <span className={styles.metricLabel}>Mature Carbon Potential</span>
                <span className={styles.metricVal}>{((selectedScenarioData.total_selected ?? 0) * 0.5).toLocaleString()} t CO₂e</span>
              </div>
              <div className={styles.spacingBadge}>
                <span className="material-symbols-outlined" style={{ fontSize: '14px', color: 'var(--secondary)' }}>straighten</span>
                <span>Spacing Constraint: ≥10m Unit Center</span>
              </div>
            </motion.div>
          )}

          {(studyAreaGeometry || isFiltering) && (
            <motion.div
              className={styles.metrics}
              initial={{ opacity: 0, y: -6 }}
              animate={{ opacity: 1, y: 0 }}
              key="filtered"
            >
              <div className={styles.metric}>
                <span className={styles.metricLabel}>Units in Envelope</span>
                <span className={styles.metricVal} data-testid="filtered-unit-count">
                  {isFiltering ? '...' : (filteredData?.summary.total_units ?? 0).toLocaleString()}
                </span>
              </div>
              <div className={styles.metric}>
                <span className={styles.metricLabel}>Mean UEHI</span>
                <span className={styles.metricVal}>
                  {isFiltering
                    ? '...'
                    : filteredData?.summary.mean_uehi !== null && filteredData?.summary.mean_uehi !== undefined
                      ? filteredData.summary.mean_uehi.toFixed(2)
                      : 'N/A'}
                </span>
              </div>
              <div className={styles.metric}>
                <span className={styles.metricLabel}>Est. Carbon</span>
                <span className={styles.metricVal}>
                  {isFiltering ? '...' : `${((filteredData?.summary.total_units ?? 0) * 0.5).toLocaleString()} t CO₂e`}
                </span>
              </div>
              <button
                type="button"
                data-testid="clear-spatial-filter-btn"
                onClick={handleClearArea}
                className={styles.clearAreaBtn}
              >
                Clear Selection
              </button>
            </motion.div>
          )}
        </div>
      </header>

      <div className={styles.mapLayout}>
        {/* Collapsible Spatial Results Drawer */}
        {studyAreaGeometry && resultsOpen && (
          <aside className={styles.resultsPanel} data-testid="planting-results-panel">
            <div className={styles.resultsHeader}>
              <div className={styles.resultsTitleBlock}>
                <span className={styles.resultsKicker}>
                  {searchResult ? `${activeRadiusOption.label} (${activeRadiusOption.areaLabel}) Buffer` : 'Custom Polygon Filter'}
                </span>
                <span className={styles.resultsTitle}>
                  {searchResult ? searchResult.name : 'Drawn Study Area'}
                </span>
              </div>
              <button
                type="button"
                data-testid="results-collapse-btn"
                onClick={() => setResultsOpen(false)}
                className={styles.resultsCloseBtn}
                aria-label="Hide results panel"
              >
                Hide
              </button>
            </div>

            <div className={styles.resultsBody}>
              {isFiltering ? (
                <div className={styles.resultsNotice}>
                  Filtering scenario units strictly inside the active boundary...
                </div>
              ) : filterError ? (
                <div className={styles.resultsNotice} style={{ color: 'var(--risk-critical)' }}>
                  {filterError}
                </div>
              ) : filteredData ? (
                <>
                  <div className={styles.resultsStatsGrid}>
                    <div className={styles.resultsStatBox}>
                      <span className={styles.metricLabel}>Units</span>
                      <span className={styles.metricVal}>{filteredData.summary.total_units.toLocaleString()}</span>
                    </div>
                    <div className={styles.resultsStatBox}>
                      <span className={styles.metricLabel}>Mean UEHI</span>
                      <span className={styles.metricVal}>
                        {filteredData.summary.mean_uehi !== null ? filteredData.summary.mean_uehi.toFixed(2) : 'N/A'}
                      </span>
                    </div>
                    <div className={styles.resultsStatBox}>
                      <span className={styles.metricLabel}>Carbon</span>
                      <span className={styles.metricVal}>{(filteredData.summary.total_units * 0.5).toLocaleString()}t</span>
                    </div>
                  </div>

                  {filteredData.summary.class_distribution && Object.keys(filteredData.summary.class_distribution).length > 0 && (
                    <div>
                      <div className={styles.resultsSectionTitle}>
                        Candidate Parcel Classes
                        {typeof filteredData.summary.total_candidate_areas === 'number'
                          ? ` (${filteredData.summary.total_candidate_areas} parcels)`
                          : ''}
                      </div>
                      <div className={styles.distList}>
                        {Object.entries(filteredData.summary.class_distribution).map(([cls, count]) => (
                          <div key={cls} className={styles.distRow}>
                            <span>{cls}</span>
                            <span className={styles.distCount}>{count.toLocaleString()}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {filteredData.summary.risk_distribution && Object.keys(filteredData.summary.risk_distribution).length > 0 && (
                    <div>
                      <div className={styles.resultsSectionTitle}>Block Risk Breakdown</div>
                      <div className={styles.distList}>
                        {Object.entries(filteredData.summary.risk_distribution).map(([risk, count]) => (
                          <div key={risk} className={styles.distRow}>
                            <span>{risk}</span>
                            <span className={styles.distCount}>{count.toLocaleString()}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  <div>
                    <div className={styles.resultsSectionTitle}>
                      Filtered Planting Units ({previewFeatures.length}
                      {filteredData.summary.total_units > previewFeatures.length ? ` of ${filteredData.summary.total_units.toLocaleString()}` : ''})
                    </div>
                    {previewFeatures.length === 0 ? (
                      <div className={styles.resultsNotice}>
                        No planting opportunity units found inside this boundary for the selected scenario.
                      </div>
                    ) : (
                      <div className={styles.unitList}>
                        {previewFeatures.map((feat, idx) => {
                          const props = (feat.properties || {}) as Record<string, unknown>;
                          const uid = String(props.planting_unit_id || idx);
                          const isSel = selectedUnit?.id === uid || selectedUnit?.unitUuid === uid;
                          const uehiVal = props.uehi_score !== null && props.uehi_score !== undefined
                            ? Number(props.uehi_score).toFixed(1)
                            : 'N/A';
                          return (
                            <button
                              key={uid}
                              type="button"
                              onClick={() => handleSelectUnitFromList(feat)}
                              className={`${styles.unitListItem} ${isSel ? styles.unitListItemActive : ''}`}
                            >
                              <span>{uid.slice(0, 8)}… · {formatCandidateClass(props.candidate_class ? String(props.candidate_class) : null)}</span>
                              <span>UEHI {uehiVal}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </>
              ) : null}
            </div>
          </aside>
        )}

        <div className={styles.mapWrapper}>
          {studyAreaGeometry && !resultsOpen && (
            <button
              type="button"
              data-testid="results-expand-btn"
              onClick={() => setResultsOpen(true)}
              className={styles.resultsToggleBtn}
            >
              Results ({isFiltering ? '...' : (filteredData?.summary.total_units ?? 0).toLocaleString()})
            </button>
          )}

          <MapView
            onBlockClick={handleBlockClick}
            onPlantingUnitClick={handlePlantingUnitClick}
            studyAreaGeometry={studyAreaGeometry}
            onAnalyzeStudyArea={handleAnalyzeStudyArea}
            searchResult={searchResult}
            plantingConfig={plantingConfig}
            selectedUnitId={selectedUnit?.id || null}
            selectedUnitLocation={selectedUnit ? { id: selectedUnit.id, lat: selectedUnit.lat, lng: selectedUnit.lng } : null}
            showUehi={false}
            initialZoom={searchResult ? 14 : 15}
            initialCenter={searchResult ? [searchResult.lng, searchResult.lat] : INITIAL_CENTER}
          />
        </div>

        <PlantingDetail
          unit={selectedUnit}
          onClose={handleCloseDetail}
        />
      </div>
    </div>
  );
}

export default function PlantingPage() {
  return (
    <Suspense
      fallback={
        <div style={{ padding: '32px', fontFamily: 'var(--font-jetbrains-mono)', color: 'var(--primary)' }}>
          Authenticating and loading planting intervention model...
        </div>
      }
    >
      <PlantingPageContent />
    </Suspense>
  );
}
