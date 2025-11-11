import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand, QueryCommand, GetCommand, PutCommand, DeleteCommand } from "@aws-sdk/lib-dynamodb";

const REGION = process.env.AWS_REGION || 'us-east-1';
const TABLE_NAME = process.env.DYNAMO_TABLE_NAME || 'pulsecall-monitor';

const ddb = new DynamoDBClient({ region: REGION });
const doc = DynamoDBDocumentClient.from(ddb);

export async function getMonitoredNumbers(): Promise<any[]> {
    // Scan for items where SK begins with PHONENUMBER# and return plain items
    const params = {
        TableName: TABLE_NAME,
        // small projection to minimise data transfer
        ProjectionExpression: "PK, SK, e164, active, description, prompt_version, expected_signals, company_id"
    };
    const res = await doc.send(new ScanCommand(params));
    const items = res.Items || [];

    // Filter phone number items which have SK starting with PHONENUMBER# or PK starting with COMPANY# and SK PHONENUMBER
    const phones = items.filter(it => {
        if (!it.SK) return false;
        return String(it.SK).startsWith('PHONENUMBER#') || String(it.SK).startsWith('PHONENUMBER+');
    }).map(it => ({
        PK: it.PK,
        SK: it.SK,
        e164: it.e164,
        active: it.active,
        description: it.description,
        prompt_version: it.prompt_version,
        expected_signals: it.expected_signals,
    }));

    // If none found via SK, also check items where PK starts with COMPANY# and SK starts with PHONENUMBER# (full table scan handles it earlier)
    return phones;
}

export async function getCompanyItems(companyId: string): Promise<any[]> {
    const key = `COMPANY#${companyId}`;
    const params = {
        TableName: TABLE_NAME,
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: { ':pk': key },
    };
    try {
        const res = await doc.send(new QueryCommand(params));
        return res.Items || [];
    } catch (err) {
        // if query fails (e.g., no GSI/keys), return empty
        return [];
    }
}

export async function getPhoneItem(e164: string, companyId?: string): Promise<any | null> {
    // Try direct get when companyId is provided
    if (companyId) {
        const pk = `COMPANY#${companyId}`;
        const sk = `PHONENUMBER#${e164}`;
        try {
            const res = await doc.send(new GetCommand({ TableName: TABLE_NAME, Key: { PK: pk, SK: sk } }));
            return res.Item || null;
        } catch (err) {
            return null;
        }
    }

    // Otherwise scan for an item with SK = PHONENUMBER#<e164>
    try {
        const sk = `PHONENUMBER#${e164}`;
        const res = await doc.send(new ScanCommand({
            TableName: TABLE_NAME,
            FilterExpression: '#SK = :sk',
            ExpressionAttributeNames: { '#SK': 'SK' },
            ExpressionAttributeValues: { ':sk': sk },
            Limit: 1
        }));
        if (res.Items && res.Items.length > 0) return res.Items[0];
    } catch (err) {
        // ignore
    }
    return null;
}

export async function putCallRun(params: {
    e164: string;
    companyId?: string;
    callSid: string;
    ts: string;
    twilio?: any;
    observed_signals?: any;
    expected_signals?: any;
    adjudication?: any;
    nova?: any;
}) {
    const { e164, companyId, callSid, ts, twilio, observed_signals, expected_signals, adjudication, nova } = params;
    const item: any = {
        PK: `PHONENUMBER#${e164}`,
        SK: `CALLRUN#${ts}#${callSid}`,
        e164,
        ts,
        twilio: twilio || {},
        observed_signals: observed_signals || {},
        expected_signals: expected_signals || {},
        adjudication: adjudication || {}
    };
    if (nova) {
        item.nova = nova;
    }
    if (companyId) {
        item.GSI1PK = `COMPANY#${companyId}`;
        item.GSI1SK = `${ts}#${e164}#${callSid}`;
    }

    await doc.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
    return item;
}

export async function getCallRuns(e164: string, limit: number = 10): Promise<any[]> {
    // Query call runs for a phone number (PK = PHONENUMBER#<e164>, SK starts with CALLRUN#)
    const pk = `PHONENUMBER#${e164}`;
    const params = {
        TableName: TABLE_NAME,
        KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
        ExpressionAttributeValues: {
            ':pk': pk,
            ':prefix': 'CALLRUN#'
        },
        ScanIndexForward: false, // newest first
        Limit: limit
    };
    
    try {
        const res = await doc.send(new QueryCommand(params));
        return res.Items || [];
    } catch (err) {
        console.error('Error fetching call runs', err);
        return [];
    }
}

// ============= NEW STRUCTURE HELPERS (PHONELINE# based) =============

/**
 * Get phone line metadata (PK=PHONELINE#e164, SK=METADATA)
 */
export async function getPhoneLineMetadata(e164: string): Promise<any | null> {
    const pk = `PHONELINE#${e164}`;
    const sk = 'METADATA';
    
    try {
        const res = await doc.send(new GetCommand({
            TableName: TABLE_NAME,
            Key: { PK: pk, SK: sk }
        }));
        return res.Item || null;
    } catch (err) {
        console.error('Error fetching phone line metadata:', err);
        return null;
    }
}

/**
 * Get business hours for a phone line (PK=PHONELINE#e164, SK=BUSINESSHOURS)
 */
export async function getBusinessHours(e164: string): Promise<any | null> {
    const pk = `PHONELINE#${e164}`;
    const sk = 'BUSINESSHOURS';
    
    try {
        const res = await doc.send(new GetCommand({
            TableName: TABLE_NAME,
            Key: { PK: pk, SK: sk }
        }));
        return res.Item || null;
    } catch (err) {
        console.error('Error fetching business hours:', err);
        return null;
    }
}

/**
 * Get holiday greeting for a specific date (PK=PHONELINE#e164, SK=HOLIDAY#YYYY-MM-DD)
 */
export async function getHolidayGreeting(e164: string, date: string): Promise<any | null> {
    const pk = `PHONELINE#${e164}`;
    const sk = `HOLIDAY#${date}`;
    
    try {
        const res = await doc.send(new GetCommand({
            TableName: TABLE_NAME,
            Key: { PK: pk, SK: sk }
        }));
        return res.Item || null;
    } catch (err) {
        console.error('Error fetching holiday greeting:', err);
        return null;
    }
}

/**
 * Get all holidays for a phone line
 */
export async function getAllHolidays(e164: string): Promise<any[]> {
    const pk = `PHONELINE#${e164}`;
    
    try {
        const res = await doc.send(new QueryCommand({
            TableName: TABLE_NAME,
            KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
            ExpressionAttributeValues: {
                ':pk': pk,
                ':prefix': 'HOLIDAY#'
            }
        }));
        return res.Items || [];
    } catch (err) {
        console.error('Error fetching holidays:', err);
        return [];
    }
}

/**
 * Get all active phone lines (scan for METADATA items where active=true)
 */
export async function getAllActivePhoneLines(): Promise<any[]> {
    try {
        const res = await doc.send(new ScanCommand({
            TableName: TABLE_NAME,
            FilterExpression: '#SK = :sk AND #active = :active',
            ExpressionAttributeNames: {
                '#SK': 'SK',
                '#active': 'active'
            },
            ExpressionAttributeValues: {
                ':sk': 'METADATA',
                ':active': true
            }
        }));
        return res.Items || [];
    } catch (err) {
        console.error('Error fetching active phone lines:', err);
        return [];
    }
}

/**
 * Determine the current scenario for a phone line based on time and holidays
 * Returns: { scenario: 'business_hours' | 'after_hours' | 'holiday', expected_message: string }
 */
export async function determineScenario(e164: string): Promise<{ scenario: string; expected_message: string } | null> {
    // Get metadata for timezone
    const metadata = await getPhoneLineMetadata(e164);
    if (!metadata) {
        console.error('No metadata found for phone line:', e164);
        return null;
    }
    
    const timezone = metadata.time_zone || 'America/New_York';
    
    // Get current date/time in the phone line's timezone
    const now = new Date();
    const formatter = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
        weekday: 'short'
    });
    
    const parts = formatter.formatToParts(now);
    const year = parts.find(p => p.type === 'year')?.value || '';
    const month = parts.find(p => p.type === 'month')?.value || '';
    const day = parts.find(p => p.type === 'day')?.value || '';
    const hour = parts.find(p => p.type === 'hour')?.value || '';
    const minute = parts.find(p => p.type === 'minute')?.value || '';
    const weekday = parts.find(p => p.type === 'weekday')?.value || '';
    
    const currentDate = `${year}-${month}-${day}`;
    const currentTime = `${hour}:${minute}`;
    const dayOfWeek = now.getDay(); // 0=Sunday, 1=Monday, ..., 6=Saturday
    
    console.log(`[SCENARIO] Checking for ${e164}: Date=${currentDate}, Time=${currentTime}, Day=${dayOfWeek} (${weekday})`);
    
    // PRIORITY 1: Check if today is a holiday
    const holiday = await getHolidayGreeting(e164, currentDate);
    if (holiday) {
        console.log(`[SCENARIO] Holiday detected: ${holiday.holiday_name || 'Holiday'}`);
        return {
            scenario: 'holiday',
            expected_message: holiday.expected_message || holiday.greeting || 'Holiday greeting'
        };
    }
    
    // Get business hours
    const businessHours = await getBusinessHours(e164);
    if (!businessHours) {
        console.error('No business hours found for phone line:', e164);
        return null;
    }
    
    const startTime = businessHours.start_time || '09:00';
    const endTime = businessHours.end_time || '17:00';
    
    // Get working days (default to Monday-Friday if not specified)
    const workingDays = businessHours.working_days || [1, 2, 3, 4, 5]; // 0=Sun, 1=Mon, ..., 6=Sat
    
    console.log(`[SCENARIO] Business hours: ${startTime}-${endTime}, Working days: ${JSON.stringify(workingDays)}`);
    
    // PRIORITY 2: Check if today is a NON-WORKING DAY (weekend/closed day)
    if (!workingDays.includes(dayOfWeek)) {
        console.log(`[SCENARIO] Non-working day (day ${dayOfWeek} not in working days) - using weekend_greeting`);
        return {
            scenario: 'weekend',
            expected_message: businessHours.weekend_greeting || businessHours.after_hours_greeting || 'We are closed on weekends'
        };
    }
    
    // PRIORITY 3: Check if current time is within business hours (on a working day)
    if (currentTime >= startTime && currentTime < endTime) {
        console.log(`[SCENARIO] Business hours (${currentTime} is between ${startTime} and ${endTime})`);
        return {
            scenario: 'business_hours',
            expected_message: businessHours.greeting || 'Thank you for calling'
        };
    } else {
        console.log(`[SCENARIO] After hours on working day (${currentTime} is outside ${startTime}-${endTime})`);
        return {
            scenario: 'after_hours',
            expected_message: businessHours.after_hours_greeting || 'Closed'
        };
    }
}

/**
 * Store test result with scenario information
 */
export async function putLineTestResult(params: {
    e164: string;
    callSid: string;
    ts: string;
    scenario: string;
    expected_message: string;
    heard_message: string;
    status: 'PASS' | 'FAIL';
    confidence?: number;
    audioUrl?: string;
    adjudication?: any;
}): Promise<any> {
    const { e164, callSid, ts, scenario, expected_message, heard_message, status, confidence, audioUrl, adjudication } = params;
    
    const item: any = {
        PK: `PHONELINE#${e164}`,
        SK: `TESTRESULT#${ts}#${callSid}`,
        e164,
        callSid,
        ts,
        scenario,
        expected_message,
        heard_message,
        status,
        confidence: confidence || 0,
        audioUrl: audioUrl || null,
        adjudication: adjudication || {},
        created_at: new Date().toISOString()
    };
    
    await doc.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
    return item;
}

/**
 * Get test results for a phone line
 */
export async function getLineTestResults(e164: string, limit: number = 20): Promise<any[]> {
    const pk = `PHONELINE#${e164}`;
    
    try {
        const res = await doc.send(new QueryCommand({
            TableName: TABLE_NAME,
            KeyConditionExpression: 'PK = :pk AND begins_with(SK, :prefix)',
            ExpressionAttributeValues: {
                ':pk': pk,
                ':prefix': 'TESTRESULT#'
            },
            ScanIndexForward: false, // newest first
            Limit: limit
        }));
        return res.Items || [];
    } catch (err) {
        console.error('Error fetching test results:', err);
        return [];
    }
}

// ============= CRUD OPERATIONS =============

/**
 * Create a new phone line with metadata and business hours
 */
export async function createPhoneLine(params: {
    phone_number: string;
    company_id: string;
    description?: string;
    time_zone: string;
    active: boolean;
    business_hours: {
        start_time: string;
        end_time: string;
        greeting: string;
        after_hours_greeting: string;
        weekend_greeting?: string;
        working_days?: number[]; // Array of day numbers: 0=Sunday, 1=Monday, ..., 6=Saturday
    };
}): Promise<void> {
    const { phone_number, company_id, description, time_zone, active, business_hours } = params;
    const pk = `PHONELINE#${phone_number}`;
    const created_at = new Date().toISOString();
    
    // Create METADATA item
    const metadataItem = {
        PK: pk,
        SK: 'METADATA',
        phone_number,
        company_id,
        description: description || '',
        time_zone,
        active,
        created_at,
        GSI1PK: `COMPANY#${company_id}`,
        GSI1SK: pk
    };
    
    // Create BUSINESSHOURS item with default working days (Monday-Friday) and weekend greeting
    const businessHoursItem = {
        PK: pk,
        SK: 'BUSINESSHOURS',
        start_time: business_hours.start_time,
        end_time: business_hours.end_time,
        greeting: business_hours.greeting,
        after_hours_greeting: business_hours.after_hours_greeting,
        weekend_greeting: business_hours.weekend_greeting || business_hours.after_hours_greeting || 'We are closed on weekends',
        working_days: business_hours.working_days || [1, 2, 3, 4, 5], // Default: Mon-Fri
        created_at
    };
    
    // Put both items
    await doc.send(new PutCommand({ TableName: TABLE_NAME, Item: metadataItem }));
    await doc.send(new PutCommand({ TableName: TABLE_NAME, Item: businessHoursItem }));
}

/**
 * Update phone line metadata
 */
export async function updatePhoneLineMetadata(phone_number: string, updates: {
    company_id?: string;
    description?: string;
    time_zone?: string;
    active?: boolean;
}): Promise<void> {
    const pk = `PHONELINE#${phone_number}`;
    const sk = 'METADATA';
    
    // Get current item first
    const current = await getPhoneLineMetadata(phone_number);
    if (!current) {
        throw new Error('Phone line not found');
    }
    
    // Merge updates
    const updated = {
        ...current,
        ...updates,
        updated_at: new Date().toISOString()
    };
    
    // Update GSI keys if company_id changed
    if (updates.company_id) {
        updated.GSI1PK = `COMPANY#${updates.company_id}`;
    }
    
    await doc.send(new PutCommand({ TableName: TABLE_NAME, Item: updated }));
}

/**
 * Update business hours for a phone line
 */
export async function updateBusinessHours(phone_number: string, updates: {
    start_time?: string;
    end_time?: string;
    greeting?: string;
    after_hours_greeting?: string;
    weekend_greeting?: string;
    working_days?: number[]; // Array of day numbers: 0=Sunday, 1=Monday, ..., 6=Saturday
}): Promise<void> {
    const pk = `PHONELINE#${phone_number}`;
    const sk = 'BUSINESSHOURS';
    
    // Get current business hours
    const current = await getBusinessHours(phone_number);
    if (!current) {
        throw new Error('Business hours not found');
    }
    
    // Merge updates
    const updated = {
        ...current,
        ...updates,
        updated_at: new Date().toISOString()
    };
    
    await doc.send(new PutCommand({ TableName: TABLE_NAME, Item: updated }));
}

/**
 * Create a holiday greeting for a phone line
 */
export async function createHoliday(params: {
    phone_number: string;
    holiday_name: string;
    holiday_date: string;
    expected_message: string;
}): Promise<void> {
    const { phone_number, holiday_name, holiday_date, expected_message } = params;
    const pk = `PHONELINE#${phone_number}`;
    const sk = `HOLIDAY#${holiday_date}`;
    
    const item = {
        PK: pk,
        SK: sk,
        holiday_name,
        holiday_date,
        expected_message,
        start_time: '00:00',
        end_time: '23:59',
        created_at: new Date().toISOString()
    };
    
    await doc.send(new PutCommand({ TableName: TABLE_NAME, Item: item }));
}

/**
 * Delete a phone line and all associated data (metadata, business hours, holidays, test results)
 */
export async function deletePhoneLine(phone_number: string): Promise<void> {
    const pk = `PHONELINE#${phone_number}`;
    
    // Query all items for this phone line
    const res = await doc.send(new QueryCommand({
        TableName: TABLE_NAME,
        KeyConditionExpression: 'PK = :pk',
        ExpressionAttributeValues: {
            ':pk': pk
        }
    }));
    
    const items = res.Items || [];
    
    // Delete all items
    for (const item of items) {
        await doc.send(new DeleteCommand({
            TableName: TABLE_NAME,
            Key: {
                PK: item.PK,
                SK: item.SK
            }
        }));
    }
}

/**
 * Delete a specific holiday
 */
export async function deleteHoliday(phone_number: string, holiday_date: string): Promise<void> {
    const pk = `PHONELINE#${phone_number}`;
    const sk = `HOLIDAY#${holiday_date}`;
    
    await doc.send(new DeleteCommand({
        TableName: TABLE_NAME,
        Key: {
            PK: pk,
            SK: sk
        }
    }));
}

/**
 * Update a test result with the recording URL after Twilio completes the recording
 * Will retry up to 3 times if test result doesn't exist yet (race condition with test completion)
 */
export async function updateTestResultWithRecording(callSid: string, recordingUrl: string): Promise<void> {
    console.log(`[DYNAMO] updateTestResultWithRecording called with callSid: ${callSid}, recordingUrl: ${recordingUrl}`);
    
    const maxRetries = 3;
    const retryDelay = 2000; // 2 seconds
    
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
        try {
            console.log(`[DYNAMO] Attempt ${attempt}/${maxRetries} - Scanning table for callSid: ${callSid}`);
            
            const scanParams = {
                TableName: TABLE_NAME,
                FilterExpression: 'callSid = :csid',
                ExpressionAttributeValues: {
                    ':csid': callSid,
                },
            };
            
            const scanResult = await doc.send(new ScanCommand(scanParams));
            const items = scanResult.Items || [];
            
            console.log(`[DYNAMO] Scan found ${items.length} items`);
            
            if (items.length === 0) {
                if (attempt < maxRetries) {
                    console.warn(`[DYNAMO] ⚠️ No test result found yet for callSid: ${callSid}, will retry in ${retryDelay}ms...`);
                    await new Promise(resolve => setTimeout(resolve, retryDelay));
                    continue; // Try again
                } else {
                    console.warn(`[DYNAMO] ❌ No test result found for callSid: ${callSid} after ${maxRetries} attempts`);
                    return;
                }
            }
            
            // Found the test result - update it
            const item = items[0];
            console.log(`[DYNAMO] Found test result: PK=${item.PK}, SK=${item.SK}`);
            
            await doc.send(new PutCommand({ 
                TableName: TABLE_NAME, 
                Item: { 
                    ...item, 
                    recording_url: recordingUrl, 
                    updated_at: new Date().toISOString() 
                } 
            }));
            
            console.log(`[DYNAMO] ✅ Successfully updated test result ${item.PK}/${item.SK} with recording URL`);
            return; // Success!
            
        } catch (err: any) {
            console.error(`[DYNAMO] ❌ Error updating test result with recording (attempt ${attempt}):`, err);
            if (attempt === maxRetries) {
                throw err;
            }
        }
    }
}

export default {
    // Old structure helpers (legacy)
    getMonitoredNumbers,
    getCompanyItems,
    getPhoneItem,
    putCallRun,
    getCallRuns,
    
    // New structure helpers
    getPhoneLineMetadata,
    getBusinessHours,
    getHolidayGreeting,
    getAllHolidays,
    getAllActivePhoneLines,
    determineScenario,
    putLineTestResult,
    getLineTestResults,
    updateTestResultWithRecording,
    
    // CRUD operations
    createPhoneLine,
    updatePhoneLineMetadata,
    updateBusinessHours,
    createHoliday,
    deletePhoneLine,
    deleteHoliday,
};
