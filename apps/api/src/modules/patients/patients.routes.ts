import { Router } from 'express';
import { patientRoutes } from './patients.controller';
import { patientsSearchRouter } from './patients-search.router';
import { medicalHistoryRoutes } from './medical-history.controller';
import { patientPhotoRoutes } from './photo.controller';
import { encounterRoutes } from '../encounters/encounters.controller';
import encounterLazyLoadRouter from '../encounters/encounter-lazy-load.routes';

const router = Router();

// Split routers for improved organization (Issue #1515)
router.use('/', patientsSearchRouter);

// Existing controllers
router.use('/', medicalHistoryRoutes);
router.use('/', patientPhotoRoutes);
router.use('/', patientRoutes);

// Nested patient-scoped encounter routes (#2028)
router.use('/:patientId/encounters', encounterRoutes);
router.use('/:patientId/encounters', encounterLazyLoadRouter);

export default router;
