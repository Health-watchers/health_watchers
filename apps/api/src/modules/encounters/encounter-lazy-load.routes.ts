import { Router } from 'express';
import { authenticate as protect } from '../../middlewares/auth.middleware';
import { clinicScope } from '../../middlewares/clinic-scope.middleware';
import { parseLazyLoadQuery } from '../../middlewares/lazy-load.middleware';
import {
  getEncounterRelation,
  getMultipleEncounterRelations,
} from './encounter-lazy-load.controller';

const router = Router({ mergeParams: true });

router.use(protect);
router.use(clinicScope);
router.use(parseLazyLoadQuery);

// Load a single relationship on-demand
router.get('/:encounterId/relation/:relation', getEncounterRelation);

// Load multiple relationships at once
router.get('/:encounterId/relations', getMultipleEncounterRelations);

export default router;
