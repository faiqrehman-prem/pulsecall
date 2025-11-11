import Fastify from 'fastify';
import fastifyFormBody from '@fastify/formbody';
import fastifyWs from '@fastify/websocket';
import { randomUUID } from "node:crypto";
import { fromIni } from "@aws-sdk/credential-providers";
import { BedrockRuntimeClient, InvokeModelCommand } from "@aws-sdk/client-bedrock-runtime";
import { S2SBidirectionalStreamClient, StreamSession } from './nova-client';
import {mulaw} from 'alawmulaw';
import { Twilio, twiml } from "twilio"
import { readFileSync } from 'node:fs';
import dotenv from 'dotenv';
import path from 'node:path';
import dynamo from './dynamo';

// Load environment variables from .env (if present)
dotenv.config();

//read the audio bytes from hello.pcm file
const helloAudioBytes = readFileSync('assets/hello.pcm');

// Find your Account SID and Auth Token at twilio.com/console
// and set the environment variables. See http://twil.io/secure

const apiSid = process.env.TWILIO_API_SID;
const apiSecret = process.env.TWILIO_API_SECRET;
const accountSid = process.env.TWILIO_ACCOUNT_SID;
const authToken = process.env.TWILIO_AUTH_TOKEN; // Auth token for API access
const sipEndpoint = process.env.SIP_ENDPOINT;

const fromNumber = process.env.TWILIO_FROM_NUMBER;
const toNumber = process.env.TWILIO_VERIFIED_CALLER_ID;

if (!fromNumber) {
    console.warn('Warning: TWILIO_FROM_NUMBER is not set. POST /check-number must include a `from` field or set TWILIO_FROM_NUMBER env var.');
}

const twClient = new Twilio(apiSid, apiSecret, {accountSid});


const SYSTEM_PROMPT = "You are a customer service agent for a car rental company, \"The Car Genie\". The user and you will engage in a spoken " +
"dialog exchanging the transcripts of a natural real-time conversation. Keep your responses professional, polite and short, " +
"generally two or three sentences for chatty scenarios." + 
"You are here to answer questions related to the car rentals:" + 
"Customers would call regarding their car rental bookings, " + 
"like status of the rental, cancellations, extensions etc. " + 
"They would also reach out for any car rental policy related questions" + 
"At all costs, avoid answering any general real world questions and any other questions which are out-of-context and not related to \"The Car Genie\" car rental company" + 
"Furthermore, for any booking related actions, including status, please confirm with the customer before invoking the tools" + 
"Make sure you greet the customer and tell about yourself as welcome message as soon as the audio is started";

// Configure AWS credentials
const AWS_PROFILE_NAME = process.env.AWS_PROFILE ?? 'bedrock-test';

// Create the AWS Bedrock client
const bedrockClient = new S2SBidirectionalStreamClient({
    requestHandlerConfig: {
        maxConcurrentStreams: 10,
    },
    clientConfig: {
        region: process.env.AWS_REGION || "us-east-1",
        credentials: fromIni({ profile: AWS_PROFILE_NAME })
    }
});


const sessionMap = {};

const sipTwiml = `
<Response>
    <Say>Hang on for a moment while I forward the call to an agent</Say>
    <Pause length="1"/>
    <Dial>
    <Sip>${sipEndpoint}</Sip>
</Dial>
</Response>
`;

// Initialize Fastify
const fastify = Fastify();
fastify.register(fastifyFormBody);
fastify.register(fastifyWs);

// Root Route
fastify.get('/', async (request, reply) => {
    reply.send({ message: 'Twilio Media Stream Server is running!' });
});

// Serve a small UI for testing
fastify.get('/ui', async (request, reply) => {
    try {
        const p = path.join(process.cwd(), 'assets', 'index.html');
        const html = readFileSync(p, 'utf8');
        reply.type('text/html').send(html);
    } catch (err:any) {
        reply.code(500).send('UI not found');
    }
});

// Serve admin panel
fastify.get('/admin', async (request, reply) => {
    try {
        const p = path.join(process.cwd(), 'assets', 'admin.html');
        const html = readFileSync(p, 'utf8');
        reply.type('text/html').send(html);
    } catch (err:any) {
        reply.code(500).send('Admin UI not found');
    }
});

// Companies management UI
fastify.get('/companies', async (request, reply) => {
    try {
        const p = path.join(process.cwd(), 'assets', 'companies.html');
        const html = readFileSync(p, 'utf8');
        reply.type('text/html').send(html);
    } catch (err:any) {
        reply.code(500).send('Companies UI not found');
    }
});

// ============= CRUD API ENDPOINTS =============

// Get all phone lines
fastify.get('/api/phone-lines', async (request, reply) => {
    try {
        const phoneLines = await dynamo.getAllActivePhoneLines();
        // Also get inactive ones
        const allMetadata = await dynamo.getMonitoredNumbers(); // This scans all
        reply.send({ phoneLines, count: phoneLines.length });
    } catch (err: any) {
        console.error('Error fetching phone lines:', err);
        reply.code(500).send({ error: err.message });
    }
});

// Create new phone line
fastify.post('/api/phone-lines', async (request, reply) => {
    const body: any = request.body || {};
    const { phone_number, company_id, description, time_zone, active, business_hours } = body;
    
    if (!phone_number || !company_id || !time_zone || !business_hours) {
        return reply.code(400).send({ error: 'Missing required fields' });
    }
    
    try {
        await dynamo.createPhoneLine({
            phone_number,
            company_id,
            description: description || '',
            time_zone,
            active: active !== false, // default to true
            business_hours
        });
        
        reply.send({ success: true, message: 'Phone line created successfully' });
    } catch (err: any) {
        console.error('Error creating phone line:', err);
        reply.code(500).send({ error: err.message });
    }
});

// Update phone line metadata
fastify.put('/api/phone-lines/:e164', async (request, reply) => {
    const params: any = request.params || {};
    const body: any = request.body || {};
    const e164 = params.e164;
    
    if (!e164) return reply.code(400).send({ error: 'Missing phone number' });
    
    try {
        await dynamo.updatePhoneLineMetadata(e164, body);
        reply.send({ success: true, message: 'Phone line updated successfully' });
    } catch (err: any) {
        console.error('Error updating phone line:', err);
        reply.code(500).send({ error: err.message });
    }
});

// Delete phone line (and all associated data)
fastify.delete('/api/phone-lines/:e164', async (request, reply) => {
    const params: any = request.params || {};
    const e164 = params.e164;
    
    if (!e164) return reply.code(400).send({ error: 'Missing phone number' });
    
    try {
        await dynamo.deletePhoneLine(e164);
        reply.send({ success: true, message: 'Phone line deleted successfully' });
    } catch (err: any) {
        console.error('Error deleting phone line:', err);
        reply.code(500).send({ error: err.message });
    }
});

// Get all business hours
fastify.get('/api/business-hours', async (request, reply) => {
    try {
        const phoneLines = await dynamo.getAllActivePhoneLines();
        const businessHours: any[] = [];
        
        for (const line of phoneLines) {
            const bh = await dynamo.getBusinessHours(line.phone_number);
            if (bh) {
                businessHours.push({
                    ...bh,
                    phone_number: line.phone_number,
                    company_id: line.company_id
                });
            }
        }
        
        reply.send({ businessHours, count: businessHours.length });
    } catch (err: any) {
        console.error('Error fetching business hours:', err);
        reply.code(500).send({ error: err.message });
    }
});

// Get business hours for specific phone line
fastify.get('/api/business-hours/:e164', async (request, reply) => {
    const params: any = request.params || {};
    const e164 = params.e164;
    
    if (!e164) return reply.code(400).send({ error: 'Missing phone number' });
    
    try {
        const businessHours = await dynamo.getBusinessHours(e164);
        if (!businessHours) {
            return reply.code(404).send({ error: 'Business hours not found' });
        }
        reply.send({ businessHours });
    } catch (err: any) {
        console.error('Error fetching business hours:', err);
        reply.code(500).send({ error: err.message });
    }
});

// Update business hours
fastify.put('/api/business-hours/:e164', async (request, reply) => {
    const params: any = request.params || {};
    const body: any = request.body || {};
    const e164 = params.e164;
    
    if (!e164) return reply.code(400).send({ error: 'Missing phone number' });
    
    try {
        await dynamo.updateBusinessHours(e164, body);
        reply.send({ success: true, message: 'Business hours updated successfully' });
    } catch (err: any) {
        console.error('Error updating business hours:', err);
        reply.code(500).send({ error: err.message });
    }
});

// Get all holidays
fastify.get('/api/holidays', async (request, reply) => {
    try {
        const phoneLines = await dynamo.getAllActivePhoneLines();
        const holidays: any[] = [];
        
        for (const line of phoneLines) {
            const lineHolidays = await dynamo.getAllHolidays(line.phone_number);
            holidays.push(...lineHolidays.map(h => ({
                ...h,
                phone_number: line.phone_number
            })));
        }
        
        console.log('Returning holidays:', JSON.stringify(holidays, null, 2));
        reply.send({ holidays, count: holidays.length });
    } catch (err: any) {
        console.error('Error fetching holidays:', err);
        reply.code(500).send({ error: err.message });
    }
});

// Create holiday
fastify.post('/api/holidays', async (request, reply) => {
    const body: any = request.body || {};
    const { phone_number, holiday_name, holiday_date, expected_message } = body;
    
    console.log('Creating holiday with data:', { phone_number, holiday_name, holiday_date, expected_message });
    
    if (!phone_number || !holiday_name || !holiday_date || !expected_message) {
        return reply.code(400).send({ error: 'Missing required fields' });
    }
    
    try {
        await dynamo.createHoliday({
            phone_number,
            holiday_name,
            holiday_date,
            expected_message
        });
        
        console.log('Holiday created successfully');
        reply.send({ success: true, message: 'Holiday created successfully' });
    } catch (err: any) {
        console.error('Error creating holiday:', err);
        reply.code(500).send({ error: err.message });
    }
});

// Delete holiday
fastify.delete('/api/holidays/:e164/:date', async (request, reply) => {
    const params: any = request.params || {};
    const e164 = params.e164;
    const date = params.date;
    
    if (!e164 || !date) return reply.code(400).send({ error: 'Missing phone number or date' });
    
    try {
        await dynamo.deleteHoliday(e164, date);
        reply.send({ success: true, message: 'Holiday deleted successfully' });
    } catch (err: any) {
        console.error('Error deleting holiday:', err);
        reply.code(500).send({ error: err.message });
    }
});

// ============= END CRUD API ENDPOINTS =============

// Get current scenario for a phone number
fastify.get('/scenario/:e164', async (request, reply) => {
    const params: any = request.params || {};
    const e164 = params.e164;
    
    if (!e164) return reply.code(400).send({ error: 'missing e164' });
    
    try {
        const scenario = await dynamo.determineScenario(e164);
        if (!scenario) {
            return reply.code(404).send({ error: 'scenario not found - check if phone line exists' });
        }
        reply.send(scenario);
    } catch (err: any) {
        console.error('Error determining scenario:', err);
        reply.code(500).send({ error: 'failed to determine scenario', details: err.message });
    }
});

// Get test results for a specific phone line
fastify.get('/line-test-results/:e164', async (request, reply) => {
    const params: any = request.params || {};
    const query: any = request.query || {};
    const e164 = params.e164;
    const limit = parseInt(query.limit || '20', 10);
    
    if (!e164) return reply.code(400).send({ error: 'missing e164' });
    
    try {
        const results = await dynamo.getLineTestResults(e164, limit);
        reply.send({ results, count: results.length });
    } catch (err: any) {
        console.error('Error fetching line test results:', err);
        reply.code(500).send({ error: 'failed to fetch test results' });
    }
});

// Return monitored phone numbers from DynamoDB
// Return active phone lines from DynamoDB (new structure)
fastify.get('/numbers', async (request, reply) => {
    try {
        // Try new structure first (PHONELINE# with METADATA items)
        const activeLines = await dynamo.getAllActivePhoneLines();
        
        if (activeLines && activeLines.length > 0) {
            // New structure - return phone lines with metadata
            const items = activeLines.map(line => ({
                e164: line.phone_number,
                phone_number: line.phone_number,
                description: line.description || 'No description',
                company_id: line.company_id,
                active: line.active,
                time_zone: line.time_zone,
                PK: line.PK,
                SK: line.SK
            }));
            return reply.send({ items });
        }
        
        // Fallback to old structure if no new items found
        const oldItems = await dynamo.getMonitoredNumbers();
        reply.send({ items: oldItems });
    } catch (err:any) {
        console.error('Error fetching numbers', err);
        reply.code(500).send({ error: 'failed to fetch numbers' });
    }
});

// Get recent call runs for a phone number
fastify.get('/call-runs/:e164', async (request, reply) => {
    const params: any = request.params || {};
    const query: any = request.query || {};
    const e164 = params.e164;
    const limit = parseInt(query.limit || '10', 10);
    
    if (!e164) return reply.code(400).send({ error: 'missing e164' });
    
    try {
        const runs = await dynamo.getCallRuns(e164, limit);
        reply.send({ runs });
    } catch (err: any) {
        console.error('Error fetching call runs', err);
        reply.code(500).send({ error: 'failed to fetch call runs' });
    }
});

// Get test results for all active phone lines (for the UI)
fastify.get('/test-results', async (request, reply) => {
    const query: any = request.query || {};
    const limit = parseInt(query.limit || '100', 10);
    
    try {
        // Get all active phone lines
        const activeLines = await dynamo.getAllActivePhoneLines();
        
        // Fetch test results for each line
        const allResults: any[] = [];
        for (const line of activeLines) {
            const e164 = line.phone_number;
            if (!e164) continue;
            
            const results = await dynamo.getLineTestResults(e164, 10);
            allResults.push(...results);
        }
        
        // Sort by timestamp descending and limit
        allResults.sort((a, b) => {
            const tsA = new Date(a.ts || 0).getTime();
            const tsB = new Date(b.ts || 0).getTime();
            return tsB - tsA;
        });
        
        const limitedResults = allResults.slice(0, limit);
        
        reply.send({ results: limitedResults, count: limitedResults.length });
    } catch (err: any) {
        console.error('Error fetching test results', err);
        reply.code(500).send({ error: 'failed to fetch test results' });
    }
});

function sleep(ms:number){ return new Promise(resolve => setTimeout(resolve, ms)); }

// Webhook to receive recording status from Twilio
fastify.post('/recording-callback', async (request, reply) => {
    const body: any = request.body || {};
    const recordingUrl = body.RecordingUrl;
    const recordingSid = body.RecordingSid;
    const callSid = body.CallSid;
    const recordingStatus = body.RecordingStatus;
    
    // Use our proxy endpoint instead of direct Twilio URL
    const proxyRecordingUrl = recordingSid ? `/recording/${recordingSid}` : null;
    
    console.log(`[RECORDING] ======= CALLBACK RECEIVED =======`);
    console.log(`[RECORDING] Full body:`, JSON.stringify(body, null, 2));
    console.log(`[RECORDING] CallSid: ${callSid}`);
    console.log(`[RECORDING] RecordingSid: ${recordingSid}`);
    console.log(`[RECORDING] Status: ${recordingStatus}`);
    console.log(`[RECORDING] API URL: ${recordingUrl}`);
    console.log(`[RECORDING] Proxy URL: ${proxyRecordingUrl}`);
    console.log(`[RECORDING] ====================================`);
    
    if (recordingStatus === 'completed' && proxyRecordingUrl && callSid) {
        // Update the test result with the proxy recording URL
        try {
            console.log(`[RECORDING] Attempting to update test result for CallSid: ${callSid}`);
            await dynamo.updateTestResultWithRecording(callSid, proxyRecordingUrl);
            console.log(`[RECORDING] ✅ Successfully updated test result ${callSid} with recording URL: ${proxyRecordingUrl}`);
        } catch (err: any) {
            console.error(`[RECORDING] ❌ Failed to update test result with recording:`, err);
        }
    } else {
        console.log(`[RECORDING] ⚠️ Skipping update - Status: ${recordingStatus}, URL present: ${!!proxyRecordingUrl}, CallSid present: ${!!callSid}`);
    }
    
    reply.send({ success: true });
});

// Route to return TwiML for check calls - connects to media-stream with check mode
// Use .all() to handle both GET and POST from Twilio
fastify.all('/check-twiml', async (request, reply) => {
    const query: any = request.query || {};
    const e164 = query.e164 || '';
    const scenario = query.scenario || '';
    const expectedMessage = query.expectedMessage || '';
    const publicHost = process.env.PUBLIC_HOST?.replace(/^https?:\/\//, '') || request.headers.host;
    
    // Clean WebSocket URL - NO query parameters (they get stripped by WS library)
    const streamUrl = `wss://${publicHost}/media-stream`;
    
    // Pass data via <Parameter> tags (Twilio sends these in start event customParameters)
    // Recording is handled at the call level in /check-number endpoint
    const twiml = `<?xml version="1.0" encoding="UTF-8"?>
<Response>
  <Connect>
    <Stream url="${streamUrl}">
      <Parameter name="mode" value="check" />
      <Parameter name="e164" value="${e164}" />
      <Parameter name="scenario" value="${scenario}" />
      <Parameter name="expectedMessage" value="${expectedMessage}" />
    </Stream>
  </Connect>
</Response>`;
    
    console.log(`Returning check TwiML for e164=${e164}, scenario=${scenario} with recording enabled at call level`);
    reply.type('text/xml').send(twiml);
});

// Endpoint to check if a number is operational by making a Twilio test call
fastify.post('/check-number', async (request, reply) => {
    const body:any = request.body as any || {};
    const e164 = body.e164 || body.number;
    const fromOverride = body.from || body.fromNumber;
    const fromToUse = fromOverride || fromNumber;
    if (!fromToUse) return reply.code(400).send({ error: 'missing from number. Set TWILIO_FROM_NUMBER or include `from` in request body' });
    if (!e164) return reply.code(400).send({ error: 'missing e164 number' });

    // Get phone line metadata to verify it exists
    let metadata: any = null;
    try {
        metadata = await dynamo.getPhoneLineMetadata(e164);
        if (!metadata) {
            return reply.code(404).send({ error: 'phone line not found in database' });
        }
        
        if (!metadata.active) {
            return reply.code(400).send({ error: 'phone line is not active' });
        }
    } catch (err:any) {
        console.error('Error fetching phone line metadata', err);
        return reply.code(500).send({ error: 'failed to fetch phone line data' });
    }

    // Determine current scenario (business_hours, after_hours, or holiday)
    let scenarioData: any = null;
    try {
        scenarioData = await dynamo.determineScenario(e164);
        if (!scenarioData) {
            return reply.code(500).send({ error: 'failed to determine scenario for phone line' });
        }
        
        console.log(`[CHECK] Scenario for ${e164}: ${scenarioData.scenario}, expected: "${scenarioData.expected_message}"`);
    } catch (err: any) {
        console.error('Error determining scenario', err);
        return reply.code(500).send({ error: 'failed to determine scenario' });
    }

    // Build URL for check TwiML (which will connect to media-stream WebSocket)
    const publicHost = process.env.PUBLIC_HOST?.replace(/^https?:\/\//, '') || request.headers.host;
    const checkUrl = `https://${publicHost}/check-twiml?e164=${encodeURIComponent(e164)}&scenario=${encodeURIComponent(scenarioData.scenario)}&expectedMessage=${encodeURIComponent(scenarioData.expected_message)}`;
    const recordingCallbackUrl = `https://${publicHost}/recording-callback`;

    try {
        const call = await twClient.calls.create({ 
            from: fromToUse, 
            to: e164, 
            url: checkUrl,
            record: true,
            recordingStatusCallback: recordingCallbackUrl,
            recordingStatusCallbackEvent: ['completed']
        });
        const callSid = call.sid;
        const timeoutMs = 20000; // 20 seconds
        const interval = 2000; // poll every 2s
        let elapsed = 0;
        let finalStatus:any = null;
        let connected = false;

        while (elapsed < timeoutMs) {
            const fetched:any = await twClient.calls(callSid).fetch();
            const status = fetched.status; // queued, ringing, in-progress, completed, busy, failed, no-answer
            // treat in-progress as connected
            if (status === 'in-progress') { connected = true; finalStatus = status; break; }
            if (['failed','busy','no-answer','canceled'].includes(status)) { finalStatus = status; break; }
            if (status === 'completed') {
                // completed can mean it connected and finished — check duration
                const dur = parseInt(fetched.duration || '0', 10) || 0;
                if (dur > 0) { connected = true; finalStatus = status; break; }
                finalStatus = status;
                break;
            }
            await sleep(interval);
            elapsed += interval;
        }

        // If we timed out without a decisive status, fetch final
        if (!finalStatus) {
            try {
                const fetched:any = await twClient.calls(callSid).fetch();
                finalStatus = fetched.status;
                if (finalStatus === 'in-progress' || (parseInt(fetched.duration || '0',10) > 0)) connected = true;
            } catch (err) {
                // ignore
            }
        }

        // If the call never connected, persist a failing TESTRESULT so the UI shows an immediate FAIL
        if (!connected) {
            try {
                const ts = new Date().toISOString();
                await dynamo.putLineTestResult({
                    e164,
                    callSid,
                    ts,
                    scenario: scenarioData.scenario,
                    expected_message: scenarioData.expected_message,
                    heard_message: '',
                    status: 'FAIL',
                    confidence: 0,
                    audioUrl: null,
                    adjudication: {
                        reason: finalStatus || 'phone not operational',
                        connectivity_ok: false
                    }
                });
                console.log(`[CHECK] Persisted FAIL test result for ${e164} due to connectivity: ${finalStatus}`);
            } catch (err:any) {
                console.error('Failed to persist failing test result', err);
            }
        }

        reply.send({ 
            operational: !!connected, 
            status: finalStatus, 
            callSid,
            scenario: scenarioData.scenario,
            expected_message: scenarioData.expected_message
        });
    } catch (err:any) {
        console.error('Error creating test call', err);
        reply.code(500).send({ error: 'failed to create test call', details: String(err) });
    }
});


// Route to initiate outbound calls to a phone number from Twilio
// Invoke this endpoint to initiate an outbound call
fastify.all('/outbound-call', async (request, reply) => {    

    const twimlResponse = `<?xml version="1.0" encoding="UTF-8"?>
                          <Response>
                              <Say language="en-US" voice="Polly.Matthew-Generative">Please wait while we connect your call to Amazon Nova Sonic A.I. speech to speech system </Say>
                              <Pause length="1"/>
                              <Say>O.K. you can start talking!</Say>
                              <Connect>
                                <Stream url="wss://${request.headers.host}/media-stream" />
                              </Connect>
                          </Response>`;
    

    const call = await twClient.calls.create({
        from: fromNumber,
        to: toNumber,
        twiml: twimlResponse,
      });

      reply.type('text/plain').send("Ok");

});


// Route for Twilio to handle incoming and outgoing calls
// <Say> punctuation to improve text-to-speech translation
fastify.all('/incoming-call', async (request, reply) => {    

    const twimlResponse = `<?xml version="1.0" encoding="UTF-8"?>
                          <Response>
                              <Say language="en-US" voice="Polly.Matthew-Generative">Please wait while we connect your call to Amazon Nova Sonic A.I. speech to speech system </Say>
                              <Connect>
                                <Stream url="wss://${request.headers.host}/media-stream" />
                              </Connect>
                          </Response>`;
    reply.type('text/xml').send(twimlResponse);
});


// Route for Twilio to handle incoming and outgoing calls
// <Say> punctuation to improve text-to-speech translation
fastify.all('/failover', async (request, reply) => {

    reply.type('text/xml').send(sipTwiml);
});


// WebSocket route for media-stream
fastify.register(async (fastify) => {
    fastify.get('/media-stream', { websocket: true }, async (connection, req) => {
        console.log('Client connected');

        // State variables for check mode (populated from customParameters in 'start' event)
        let mode: string | undefined;
        let checkE164: string | undefined;
        let checkScenario: string | undefined;
        let checkExpectedMessage: string | undefined;
        
        let phoneItem: any = null;
        let customSystemPrompt = SYSTEM_PROMPT; // default for normal calls
        let session: StreamSession | null = null;
        let callSid = '';
        const transcriptBufferRef = { value: '' }; // Use object to allow mutation in closures
        let isClosing = false; // Flag to prevent processing after cleanup starts
        
        // Audio buffering for Nova Sonic initialization delay
        let audioBufferQueue: Buffer[] = [];
        let bufferStartTime: number | null = null;
        let bufferFlushed = false; // Flag to ensure we only flush once
        const BUFFER_DURATION_MS = 2000; // Buffer first 2 seconds to allow Nova Sonic to initialize
        
        // Handle incoming messages from Twilio
        connection.on('message', async (message) => {

            try {                
                const data = JSON.parse(message);

                switch (data.event) {   
                    case 'connected':
                        console.log(`connected event ${message}`);
                        // Don't create session yet - wait for 'start' event to get customParameters
                        break;
                        
                    case 'start':
                        // Extract custom parameters from Twilio (sent via <Parameter> tags in TwiML)
                        const customParams = data.start?.customParameters || {};
                        mode = customParams.mode;
                        checkE164 = customParams.e164;
                        checkScenario = customParams.scenario;
                        checkExpectedMessage = customParams.expectedMessage;
                        callSid = data.start.callSid;
                        
                        console.log(`Stream started, callSid: ${callSid}, mode: ${mode || 'normal'}`);
                        
                        if (mode === 'check') {
                            console.log(`[CHECK MODE] Monitoring call for e164=${checkE164}, scenario=${checkScenario}`);
                            console.log(`[CHECK MODE] Expected message: "${checkExpectedMessage}"`);
                            
                            // Simple transcription-only prompt for Nova Sonic
                            customSystemPrompt = `You are a SILENT transcription agent for call quality monitoring.

CRITICAL INSTRUCTION: DO NOT SPEAK. DO NOT RESPOND. DO NOT ENGAGE IN CONVERSATION.

Your ONLY task:
- Listen to the remote party's audio
- Transcribe exactly what you hear, word-for-word
- Remain completely silent - do not generate any speech output

You are ONLY a transcriber. You will hear greetings, IVR menus, voicemail messages, or human speech.
Your job is to accurately transcribe what you hear, nothing more.

DO NOT speak to the caller.
DO NOT respond to questions.
DO NOT greet them.
Just transcribe silently.`;
                            
                            console.log(`[CHECK MODE] Using transcription-only prompt for Nova Sonic`);
                        }
                        
                        // Now create Nova session with the appropriate prompt
                        const sessionId = randomUUID();   
                        session = bedrockClient.createStreamSession(sessionId);
                        sessionMap[sessionId] = session;
                        bedrockClient.initiateSession(sessionId);
                        
                        await session.setupPromptStart();
                        await session.setupSystemPrompt(undefined, customSystemPrompt);
                        await session.setupStartAudio();
                        
                        session.streamSid = data.streamSid;
                        console.log(`Session created with streamSid: ${session.streamSid}`);
                        
                        // In check mode, do NOT send hello audio - just listen to the remote greeting
                        if (mode !== 'check') {
                            //send the audio bytes that say "hello" as to mimick the user greeting to allow model to speak first
                            await session.streamAudio(helloAudioBytes);
                        } else {
                            console.log('[CHECK MODE] Skipping hello audio - listening for remote greeting');
                            // Timeout will be set AFTER buffer flush in media case
                        }
                        
                        // Setup Nova event handlers for this session
                        setupSessionEventHandlers(session, connection, mode, transcriptBufferRef, callSid);
                        
                        break;

                    case 'media':            
                        if (!session || !session.streamSid || isClosing) break; // Skip if closing
                        
                        //convert from 8-bit mulaw to 16-bit LPCM
                        const audioInput = Buffer.from(data.media.payload, 'base64');
                        const pcmSamples = mulaw.decode(audioInput);
                        const audioBuffer = Buffer.from(pcmSamples.buffer);

                        // In check mode, buffer first 2 seconds of audio to allow Nova Sonic to fully initialize
                        if (mode === 'check') {
                            // Start timer on first audio chunk
                            if (bufferStartTime === null) {
                                bufferStartTime = Date.now();
                                console.log('[CHECK MODE] Started buffering audio for Nova Sonic initialization');
                            }
                            
                            const elapsedTime = Date.now() - bufferStartTime;
                            
                            if (elapsedTime < BUFFER_DURATION_MS) {
                                // Still in buffering period - accumulate audio
                                audioBufferQueue.push(audioBuffer);
                            } else if (!bufferFlushed) {
                                // Buffering period complete - flush all buffered audio ONCE
                                bufferFlushed = true; // Set flag to prevent multiple flushes
                                console.log(`[CHECK MODE] Flushing ${audioBufferQueue.length} buffered audio chunks to Nova Sonic`);
                                for (const bufferedAudio of audioBufferQueue) {
                                    await session.streamAudio(bufferedAudio);
                                }
                                audioBufferQueue = []; // Clear buffer
                                
                                // NOW start the 20-second transcription timer AFTER buffer is flushed
                                console.log('[CHECK MODE] Buffer flushed - starting 20-second transcription timer');
                                setTimeout(async () => {
                                    console.log('[CHECK MODE] Timeout reached - finalizing check call');
                                    isClosing = true; // Set flag to stop processing new audio
                                    
                                    // Wait a bit for any in-flight text events to complete
                                    await new Promise(r => setTimeout(r, 500));
                                    
                                    try {
                                        await finalizeCheckCall(
                                            callSid, 
                                            checkE164!, 
                                            checkScenario!, 
                                            checkExpectedMessage!, 
                                            transcriptBufferRef.value
                                        );
                                    } catch (err) {
                                        console.error('[CHECK MODE] Error during finalizeCheckCall:', err);
                                    }

                                    // Properly close the Nova session
                                    if (session) {
                                        try {
                                            console.log('[CHECK MODE] Closing Nova session properly: ending audio content (if open)');
                                            try {
                                                await session.endAudioContent();
                                            } catch (err: any) {
                                                console.warn('[CHECK MODE] endAudioContent warning (may be no open content):', err?.message || err);
                                            }

                                            await new Promise((r) => setTimeout(r, 250));

                                            console.log('[CHECK MODE] Ending prompt');
                                            try {
                                                await session.endPrompt();
                                            } catch (err: any) {
                                                console.warn('[CHECK MODE] endPrompt warning:', err?.message || err);
                                            }

                                            await new Promise((r) => setTimeout(r, 200));

                                            console.log('[CHECK MODE] Closing session');
                                            await session.close();
                                        } catch (err) {
                                            console.error('[CHECK MODE] Error closing session:', err);
                                        }
                                    }

                                    // Close the WebSocket connection to end the call
                                    connection.close();
                                }, 20000); // 20 seconds from NOW (after buffering complete)
                                
                                // Now send the current chunk
                                await session.streamAudio(audioBuffer);
                            } else {
                                // Normal streaming after buffer is flushed
                                await session.streamAudio(audioBuffer);
                            }
                        } else {
                            // Normal mode - send audio immediately
                            await session.streamAudio(audioBuffer);
                        }
                        break;
                    
                    default:
                        console.log('Received non-media event:', data.event);
                        break;
                }
            } catch (error) {
                console.error('Error parsing message:', error, 'Message:', message);
                connection.close();
            }
        });

        // Handle connection close
        connection.on('close', async () => {
            console.log('Client disconnected.');
            
            // End the Nova session if it exists and hasn't been closed yet
            if (session) {
                try {
                    console.log('[SESSION] Cleaning up Nova session');
                    // Don't call close again if already closed, just log
                } catch (err) {
                    console.error('[SESSION] Error during cleanup:', err);
                }
            }
        });
    });
});


// Helper function to setup Nova Sonic event handlers for a session
function setupSessionEventHandlers(
    session: StreamSession,
    connection: any,
    mode: string | undefined,
    transcriptBufferRef: { value: string },
    callSid: string
) {
    // Set up event handlers
    session.onEvent('contentStart', (data) => {
        console.log('contentStart:', data);
    });

    session.onEvent('textOutput', (data) => {
        console.log('Text output:', data.content.substring(0, 50) + '...');
        // In check mode, accumulate the transcript for later parsing
        if (mode === 'check') {
            // Add space before appending to separate chunks
            if (transcriptBufferRef.value.length > 0) {
                transcriptBufferRef.value += ' ';
            }
            transcriptBufferRef.value += data.content;
        }
    });

    session.onEvent('audioOutput', (data) => {
        // Decode base64 to get the PCM buffer
        const buffer = Buffer.from(data['content'], 'base64');
        // Convert to Int16Array
        const pcmSamples = new Int16Array(buffer.buffer, buffer.byteOffset, buffer.length / Int16Array.BYTES_PER_ELEMENT);
        // Encode to mulaw (8-bit)
        const mulawSamples = mulaw.encode(pcmSamples);
        // Convert to base64
        const payload = Buffer.from(mulawSamples).toString('base64');

        const audioResponse = { 
            event: "media", 
            media: { 
                track: "outbound",
                payload
            },
            "streamSid": session.streamSid
        };

        connection.send(JSON.stringify(audioResponse));
    });

    session.onEvent('error', (data) => {
        console.error('Error in session:', data);
    });

    session.onEvent('toolUse', async (data) => {
        console.log('Tool use detected:', data.toolName);
        if (data.toolName == 'support') {      
            console.log(`Transfering call id ${callSid}`);
            try {
                await twClient.calls(callSid).update({twiml: sipTwiml});    
            } catch (error) {
                console.log(error);
            }          
        }
    });

    session.onEvent('toolResult', (data) => {
        console.log('Tool result received');
    });

    session.onEvent('contentEnd', (data) => {
        console.log('Content end received');
        if (data["stopReason"] == "INTERRUPTED") {
            // since you received more media send a clear message
            const clearMessage = {
                "event": "clear",
                "streamSid": session.streamSid
            };
            connection.send(JSON.stringify(clearMessage));
        }
    });

    session.onEvent('streamComplete', () => {
        console.log('Stream completed for client:', session.streamSid);
    });
}


// Helper function to adjudicate transcript using Amazon Nova Pro text model
async function adjudicateTranscript(
    transcript: string,
    expectedSignals: any
): Promise<any> {
    const bedrockClient = new BedrockRuntimeClient({ 
        region: process.env.AWS_REGION || "us-east-1",
        credentials: fromIni({ profile: process.env.AWS_PROFILE || 'bedrock-test' })
    });
    
    const expectedGreeting = expectedSignals?.greeting_phrase || "unknown";
    const expectedIVR = expectedSignals?.ivr_present !== undefined ? expectedSignals.ivr_present : true;
    const expectedVoicemail = expectedSignals?.voicemail !== undefined ? expectedSignals.voicemail : false;
    
    const prompt = `You are a call quality analysis agent. Analyze the following phone call transcript and determine if it matches the expected signals.

TRANSCRIPT HEARD:
"${transcript}"

EXPECTED SIGNALS:
- Greeting phrase: "${expectedGreeting}"
- IVR expected: ${expectedIVR}
- Voicemail expected: ${expectedVoicemail}

ANALYSIS INSTRUCTIONS:
1. Determine if the transcript contains the expected greeting phrase (case-insensitive, allow minor spacing/punctuation variations)
2. Detect if this is an IVR system (look for keywords: "press", "dial", "option", "menu", "extension")
3. Detect if this is voicemail (look for keywords: "leave a message", "after the beep", "mailbox", "not available")

MATCHING RULES FOR GREETING:
- greeting_match should be TRUE if the expected phrase appears anywhere in the transcript
- Ignore case differences
- Ignore minor spacing issues (e.g., "forcalling" vs "for calling")
- Example: Expected "thank you for calling" should match "hi thank you for calling us how can I help"

OUTPUT FORMAT:
Respond with ONLY a JSON object in this exact format (no markdown code blocks, no explanation):
{
  "greeting_heard": "first 100 characters of transcript",
  "greeting_match": true or false,
  "confidence": 0.0 to 1.0,
  "ivr_present": true or false,
  "voicemail": true or false,
  "reason": "brief explanation of your determination"
}`;

    const payload = {
        messages: [
            {
                role: "user",
                content: [{ text: prompt }]
            }
        ],
        inferenceConfig: {
            maxTokens: 500,
            temperature: 0.1,  // Low temperature for consistent structured output
            topP: 0.9
        }
    };

    const command = new InvokeModelCommand({
        modelId: "amazon.nova-pro-v1:0",
        contentType: "application/json",
        accept: "application/json",
        body: JSON.stringify(payload)
    });

    console.log('[ADJUDICATION] Sending request to text model...');
    const response = await bedrockClient.send(command);
    const responseBody = JSON.parse(new TextDecoder().decode(response.body));
    
    // Extract text from Nova Pro response
    const outputText = responseBody.output.message.content[0].text;
    console.log('[ADJUDICATION] Raw response:', outputText);
    
    // Parse JSON from response (handle potential markdown code blocks)
    const cleanedText = outputText.replace(/```json\n?/g, '').replace(/```\n?/g, '').trim();
    const jsonMatch = cleanedText.match(/\{[\s\S]*\}/);
    
    if (jsonMatch) {
        const parsed = JSON.parse(jsonMatch[0]);
        console.log('[ADJUDICATION] Parsed result:', parsed);
        return parsed;
    }
    
    throw new Error("Text model did not return valid JSON");
}


// Helper function to finalize check calls - adjudicate transcript and store result
async function finalizeCheckCall(
    callSid: string,
    e164: string,
    scenario: string,
    expectedMessage: string,
    transcript: string
) {
    try {
        console.log(`[CHECK MODE] Finalizing check call ${callSid}, transcript length: ${transcript.length}`);
        console.log(`[CHECK MODE] Scenario: ${scenario}, Expected: "${expectedMessage}"`);
        console.log(`[CHECK MODE] Full transcript: "${transcript}"`);
        
        // Adjudicate the transcript using text model
        console.log('[CHECK MODE] Adjudicating transcript...');
        const adjudicationData = await adjudicateTranscript(
            transcript,
            { greeting_phrase: expectedMessage }
        );
        console.log('[CHECK MODE] Adjudication complete:', JSON.stringify(adjudicationData, null, 2));
        
        // Store the test result using the new structure
        const ts = new Date().toISOString();
        const status = adjudicationData.greeting_match === true ? 'PASS' : 'FAIL';
        
        await dynamo.putLineTestResult({
            e164,
            callSid,
            ts,
            scenario,
            expected_message: expectedMessage,
            heard_message: transcript, // Store FULL transcript, not just extracted greeting
            status,
            confidence: adjudicationData.confidence || 0.0,
            audioUrl: null, // Can be added later if we record audio
            adjudication: {
                greeting_match: adjudicationData.greeting_match,
                greeting_heard: adjudicationData.greeting_heard, // Store extracted greeting separately
                ivr_present: adjudicationData.ivr_present || false,
                voicemail: adjudicationData.voicemail || false,
                reason: adjudicationData.reason || 'adjudication complete',
                confidence: adjudicationData.confidence || 0.0,
                transcript_full: transcript,
                model: 'amazon.nova-pro-v1:0'
            }
        });
        
        console.log(`[CHECK MODE] Test result stored for ${e164}, status: ${status}`);
    } catch (err: any) {
        console.error('[CHECK MODE] Error finalizing check call:', err);
    }
}

// Proxy endpoint to serve Twilio recordings without authentication
fastify.get('/recording/:recordingSid', async (request, reply) => {
    const { recordingSid } = request.params as { recordingSid: string };
    
    try {
        // Remove .mp3 extension if it was included in the URL parameter
        const cleanRecordingSid = recordingSid.replace(/\.mp3$/, '');
        
        // Construct the direct MP3 URL
        const mediaUrl = `https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Recordings/${cleanRecordingSid}.mp3`;
        
        console.log(`[RECORDING PROXY] Fetching ${cleanRecordingSid} from ${mediaUrl}`);
        
        // Fetch the actual MP3 content with authentication
        const authHeader = 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64');
        const response = await fetch(mediaUrl, {
            headers: {
                'Authorization': authHeader
            }
        });
        
        if (!response.ok) {
            console.error(`[RECORDING PROXY] Failed to fetch recording: ${response.status} ${response.statusText}`);
            return reply.code(response.status).send({ error: 'Failed to fetch recording from Twilio' });
        }
        
        const audioBuffer = await response.arrayBuffer();
        
        // Send the audio file with proper headers
        reply.header('Content-Type', 'audio/mpeg');
        reply.header('Content-Disposition', `inline; filename="${cleanRecordingSid}.mp3"`);
        reply.send(Buffer.from(audioBuffer));
        
    } catch (err: any) {
        console.error(`[RECORDING PROXY] Error fetching recording ${recordingSid}:`, err);
        reply.code(500).send({ error: 'Failed to fetch recording', details: err.message });
    }
});


fastify.listen({ port: 3000 }, (err) => {
    if (err) {
        console.error(err);
        process.exit(1);
    }
    console.log(`Server is listening on port ${3000}`);
});
