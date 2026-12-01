import { expect } from 'chai';
import { Db } from 'mongodb';
import { Agenda, Job } from '../src';
import { mockMongo } from './helpers/mock-mongodb';

let mongoDb: Db;

const collection = 'pauseJobs';

const clearJobs = async () => {
	await mongoDb.collection(collection).deleteMany({});
};

const sleep = (ms: number) =>
	new Promise<void>(resolve => {
		setTimeout(resolve, ms);
	});

const waitFor = async (condition: () => boolean | Promise<boolean>, timeoutMs = 5000) => {
	const deadline = Date.now() + timeoutMs;
	while (!(await condition())) {
		if (Date.now() > deadline) {
			throw new Error('condition not met in time');
		}
		await sleep(20);
	}
};

interface Gate {
	started: string[];
	finished: string[];
	release: () => void;
	processor: (job: Job) => Promise<void>;
}

const createGate = (): Gate => {
	const waiting: (() => void)[] = [];
	let open = false;
	const gate: Gate = {
		started: [],
		finished: [],
		release: () => {
			open = true;
			waiting.splice(0).forEach(resolve => resolve());
		},
		processor: async (job: Job) => {
			gate.started.push(`${job.attrs.data}`);
			if (!open) {
				await new Promise<void>(resolve => {
					waiting.push(resolve);
				});
			}
			gate.finished.push(`${job.attrs.data}`);
		}
	};
	return gate;
};

const createAgenda = async (
	fifoMode: boolean,
	options: { processEvery?: string; maxConcurrency?: number; lockLimit?: number } = {}
) => {
	const agenda = new Agenda({
		mongo: mongoDb,
		db: { collection },
		fifoMode,
		processEvery: options.processEvery ?? '200 milliseconds',
		maxConcurrency: options.maxConcurrency ?? 20,
		lockLimit: options.lockLimit ?? 0,
		defaultConcurrency: 20,
		defaultLockLimit: 0
	});
	await agenda.ready;
	return agenda;
};

const queueJobs = async (agenda: Agenda, name: string, count: number) => {
	for (let i = 0; i < count; i += 1) {
		await agenda.create(name, `${i}`).save();
	}
};

const countStored = (name: string) => mongoDb.collection(collection).countDocuments({ name });

const countUnlocked = (name: string) =>
	mongoDb.collection(collection).countDocuments({ name, lockedAt: null });

const runningCount = async (agenda: Agenda) =>
	(await agenda.getRunningStats()).runningJobs as number;

const lockedCount = async (agenda: Agenda) => (await agenda.getRunningStats()).lockedJobs as number;

describe('pause and live limits', () => {
	const agendas: Agenda[] = [];
	const gates: Gate[] = [];

	const track = async (
		fifoMode: boolean,
		options?: { processEvery?: string; maxConcurrency?: number; lockLimit?: number }
	) => {
		const agenda = await createAgenda(fifoMode, options);
		agendas.push(agenda);
		return agenda;
	};

	const gate = () => {
		const created = createGate();
		gates.push(created);
		return created;
	};

	before(async () => {
		const mockedMongo = await mockMongo();
		mongoDb = mockedMongo.mongo.db();
	});

	beforeEach(clearJobs);

	afterEach(async () => {
		gates.splice(0).forEach(g => g.release());
		await Promise.all(agendas.splice(0).map(agenda => agenda.stop()));
		await clearJobs();
	});

	it('throws when updating an unknown definition', async () => {
		const agenda = await track(false);
		expect(() => agenda.updateDefinition('missing', { paused: true })).to.throw(
			'job definition [missing] does not exist'
		);
	});

	it('defines a job paused and exposes the flag in the definition', async () => {
		const agenda = await track(false);
		agenda.define('visit', async () => {}, { paused: true });
		expect(agenda.definitions.visit.paused).to.equal(true);
		agenda.updateDefinition('visit', { paused: false, concurrency: 3, lockLimit: 4 });
		expect(agenda.definitions.visit.paused).to.equal(false);
		expect(agenda.definitions.visit.concurrency).to.equal(3);
		expect(agenda.definitions.visit.lockLimit).to.equal(4);
	});

	for (const fifoMode of [false, true]) {
		describe(fifoMode ? 'fifo mode' : 'default mode', () => {
			it('does not lock a paused name on a queue scan', async () => {
				const agenda = await track(fifoMode);
				const g = gate();
				g.release();
				agenda.define('visit', g.processor, { paused: true });
				await queueJobs(agenda, 'visit', 2);
				await agenda.start();
				await sleep(700);
				expect(g.started).to.have.length(0);
				expect(await lockedCount(agenda)).to.equal(0);
				expect(await countUnlocked('visit')).to.equal(2);
			});

			it('does not lock a paused name on the fly', async () => {
				const agenda = await track(fifoMode, { processEvery: '10 seconds' });
				const g = gate();
				g.release();
				agenda.define('visit', g.processor, { paused: true });
				await agenda.start();
				await sleep(100);
				await agenda.now('visit', 'fly');
				await sleep(500);
				expect(g.started).to.have.length(0);
				expect(await countUnlocked('visit')).to.equal(1);
			});

			it('picks up waiting jobs right after unpausing, without waiting for the next scan', async () => {
				const agenda = await track(fifoMode, { processEvery: '10 seconds' });
				const g = gate();
				g.release();
				agenda.define('visit', g.processor, { paused: true });
				await agenda.start();
				await sleep(100);
				await queueJobs(agenda, 'visit', 3);
				await sleep(300);
				expect(g.started).to.have.length(0);
				agenda.updateDefinition('visit', { paused: false });
				await waitFor(() => g.finished.length === 3, 2000);
			});

			it('keeps every job when parallel fills lock past the global lock limit', async () => {
				const agenda = await track(fifoMode, { processEvery: '1 second', lockLimit: 2 });
				const visits = gate();
				const others = gate();
				agenda.define('visit', visits.processor, { paused: true });
				agenda.define('other', others.processor, { paused: true });
				await queueJobs(agenda, 'visit', 4);
				await queueJobs(agenda, 'other', 4);
				await agenda.start();
				await sleep(100);
				agenda.updateDefinition('visit', { paused: false });
				agenda.updateDefinition('other', { paused: false });
				await waitFor(() => visits.started.length + others.started.length === 2);
				await sleep(300);
				expect((await countStored('visit')) + (await countStored('other'))).to.equal(
					fifoMode ? 6 : 8
				);
				visits.release();
				others.release();
				await waitFor(() => visits.finished.length === 4 && others.finished.length === 4);
			});

			it('runs one queue fill per name at a time however many scans are triggered', async () => {
				const agenda = await track(fifoMode, { processEvery: '10 seconds' });
				const g = gate();
				const inFlight = new Map<string, number>();
				let maxInFlight = 0;
				const getNextJobToRun = agenda.db.getNextJobToRun.bind(agenda.db);
				agenda.db.getNextJobToRun = async (jobName, nextScanAt, lockDeadline) => {
					const current = (inFlight.get(jobName) ?? 0) + 1;
					inFlight.set(jobName, current);
					maxInFlight = Math.max(maxInFlight, current);
					try {
						await sleep(20);
						return await getNextJobToRun(jobName, nextScanAt, lockDeadline);
					} finally {
						inFlight.set(jobName, (inFlight.get(jobName) ?? 1) - 1);
					}
				};
				agenda.define('visit', g.processor, { paused: true, concurrency: 2, lockLimit: 2 });
				await queueJobs(agenda, 'visit', 5);
				await agenda.start();
				await sleep(100);
				agenda.updateDefinition('visit', { paused: false });
				agenda.updateDefinition('visit', { concurrency: 2 });
				agenda.updateProcessingLimits({ maxConcurrency: 4 });
				agenda.updateProcessingLimits({ maxConcurrency: 4 });
				await waitFor(() => g.started.length === 2);
				await sleep(300);
				expect(maxInFlight).to.equal(1);
				expect(await countStored('visit')).to.equal(fifoMode ? 3 : 5);
			});

			it('fills the queue again when a scan is requested while a fill is running', async () => {
				const agenda = await track(fifoMode, { processEvery: '10 seconds' });
				const g = gate();
				const getNextJobToRun = agenda.db.getNextJobToRun.bind(agenda.db);
				let slow = false;
				agenda.db.getNextJobToRun = async (jobName, nextScanAt, lockDeadline) => {
					if (slow) await sleep(200);
					return getNextJobToRun(jobName, nextScanAt, lockDeadline);
				};
				agenda.define('visit', g.processor, { concurrency: 1, lockLimit: 1 });
				await queueJobs(agenda, 'visit', 5);
				await agenda.start();
				await waitFor(() => g.started.length === 1);
				slow = true;
				agenda.updateProcessingLimits({ maxConcurrency: 20 });
				await sleep(50);
				agenda.updateDefinition('visit', { concurrency: 3, lockLimit: 3 });
				await waitFor(() => g.started.length === 3, 3000);
			});

			it('lets running jobs finish when the name gets paused', async () => {
				const agenda = await track(fifoMode);
				const g = gate();
				const failures: Error[] = [];
				agenda.on('fail', (error: Error) => failures.push(error));
				agenda.define('visit', g.processor);
				await queueJobs(agenda, 'visit', 2);
				await agenda.start();
				await waitFor(() => g.started.length === 2);
				agenda.updateDefinition('visit', { paused: true });
				await sleep(500);
				g.release();
				await waitFor(() => g.finished.length === 2);
				expect(failures).to.have.length(0);
				await queueJobs(agenda, 'visit', 1);
				await sleep(700);
				expect(g.started).to.have.length(2);
			});

			it('returns locked but not started jobs so another instance runs them', async () => {
				const first = await track(fifoMode, { processEvery: '10 seconds' });
				const firstGate = gate();
				first.define('visit', firstGate.processor, { concurrency: 1, lockLimit: 5 });
				await queueJobs(first, 'visit', 3);
				await first.start();
				await waitFor(
					async () => firstGate.started.length === 1 && (await lockedCount(first)) === 3
				);

				first.updateDefinition('visit', { paused: true });
				const released = await first.releaseLockedJobs('visit');
				expect(released).to.equal(2);
				expect(await lockedCount(first)).to.equal(1);
				expect((await first.getRunningStats()).queuedJobs).to.equal(0);
				expect(await countUnlocked('visit')).to.equal(2);

				const second = await track(fifoMode);
				const secondGate = gate();
				secondGate.release();
				second.define('visit', secondGate.processor);
				await second.start();
				await waitFor(() => secondGate.finished.length === 2);
				expect(secondGate.started).to.have.members(['1', '2']);

				firstGate.release();
				await waitFor(() => firstGate.finished.length === 1);
				await waitFor(async () => (await lockedCount(first)) === 0);
				expect(await countStored('visit')).to.equal(fifoMode ? 0 : 3);
			});

			it('releases nothing for a name without locked jobs', async () => {
				const agenda = await track(fifoMode);
				agenda.define('visit', async () => {});
				await agenda.start();
				expect(await agenda.releaseLockedJobs('visit')).to.equal(0);
			});

			it('changes the global limits on the fly', async () => {
				const agenda = await track(fifoMode, { maxConcurrency: 1, lockLimit: 1 });
				const g = gate();
				agenda.define('visit', g.processor);
				await queueJobs(agenda, 'visit', 6);
				await agenda.start();
				await waitFor(() => g.started.length === 1);
				await sleep(500);
				expect(g.started).to.have.length(1);
				expect(await lockedCount(agenda)).to.equal(1);

				agenda.updateProcessingLimits({ maxConcurrency: 3, totalLockLimit: 3 });
				await waitFor(() => g.started.length === 3);
				await sleep(500);
				expect(await runningCount(agenda)).to.equal(3);
				expect(await lockedCount(agenda)).to.equal(3);

				agenda.updateProcessingLimits({ totalLockLimit: 5 });
				await waitFor(async () => (await lockedCount(agenda)) === 5);
				await sleep(500);
				expect(await runningCount(agenda)).to.equal(3);
				expect(await lockedCount(agenda)).to.equal(5);

				agenda.updateProcessingLimits({ maxConcurrency: 4 });
				await waitFor(() => g.started.length === 4);
				await sleep(500);
				expect(g.started).to.have.length(4);

				const status = await agenda.getRunningStats();
				expect(status.config.maxConcurrency).to.equal(4);
				expect(status.config.totalLockLimit).to.equal(5);
			});

			it('changes the limits of a name on the fly', async () => {
				const agenda = await track(fifoMode);
				const g = gate();
				agenda.define('visit', g.processor, { concurrency: 1, lockLimit: 1 });
				await queueJobs(agenda, 'visit', 6);
				await agenda.start();
				await waitFor(() => g.started.length === 1);
				await sleep(500);
				expect(g.started).to.have.length(1);
				expect(await lockedCount(agenda)).to.equal(1);

				agenda.updateDefinition('visit', { concurrency: 2, lockLimit: 4 });
				await waitFor(() => g.started.length === 2);
				await sleep(500);
				expect(g.started).to.have.length(2);
				expect(await lockedCount(agenda)).to.equal(4);
			});
		});
	}
});
