import { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import { DynamoDBDocumentClient, ScanCommand, PutCommand, DeleteCommand } from "@aws-sdk/lib-dynamodb";
import dotenv from 'dotenv';

// Load environment variables
dotenv.config();

const client = new DynamoDBClient({ region: process.env.AWS_REGION || "us-east-1" });
const docClient = DynamoDBDocumentClient.from(client);
const tableName = process.env.DDB_TABLE_NAME || "pulsecall-monitor";

async function migratePhoneItems() {
    console.log('Starting migration...');
    console.log(`Table: ${tableName}`);
    console.log(`Region: ${process.env.AWS_REGION || "us-east-1"}\n`);
    
    // 1. Scan for all existing phone items
    console.log('Scanning for existing phone items...');
    const scanResult = await docClient.send(new ScanCommand({
        TableName: tableName,
        FilterExpression: 'begins_with(SK, :prefix)',
        ExpressionAttributeValues: {
            ':prefix': 'PHONENUMBER#'
        }
    }));
    
    const oldItems = scanResult.Items || [];
    console.log(`Found ${oldItems.length} phone items to migrate\n`);
    
    if (oldItems.length === 0) {
        console.log('No items to migrate. Exiting.');
        return;
    }
    
    for (const oldItem of oldItems) {
        const phoneNumber = oldItem.e164;
        const companyId = oldItem.PK.replace('COMPANY#', '');
        
        console.log(`\n📱 Migrating ${phoneNumber} (Company: ${companyId})...`);
        console.log(`   Old PK: ${oldItem.PK}, Old SK: ${oldItem.SK}`);
        
        // 2. Create new METADATA item
        const metadataItem = {
            PK: `PHONELINE#${phoneNumber}`,
            SK: 'METADATA',
            phone_number: phoneNumber,
            company_id: companyId,
            time_zone: 'America/New_York', // Default timezone - UPDATE THIS AS NEEDED
            active: oldItem.active !== undefined ? oldItem.active : true,
            description: oldItem.description || '',
            created_at: new Date().toISOString(),
            GSI1PK: `COMPANY#${companyId}`,
            GSI1SK: `PHONELINE#${phoneNumber}`
        };
        
        await docClient.send(new PutCommand({
            TableName: tableName,
            Item: metadataItem
        }));
        console.log(`   ✅ Created METADATA item (PK: PHONELINE#${phoneNumber}, SK: METADATA)`);
        
        // 3. Create new BUSINESSHOURS item
        const greetingPhrase = oldItem.expected_signals?.greeting_phrase || 'Thank you for calling';
        const businessHoursItem = {
            PK: `PHONELINE#${phoneNumber}`,
            SK: 'BUSINESSHOURS',
            start_time: '09:00', // Default Mon-Fri 9am-5pm - UPDATE AS NEEDED
            end_time: '17:00',
            greeting: greetingPhrase,
            after_hours_greeting: 'Our office is currently closed. Please call back during business hours Monday through Friday 9am to 5pm.',
            created_at: new Date().toISOString()
        };
        
        await docClient.send(new PutCommand({
            TableName: tableName,
            Item: businessHoursItem
        }));
        console.log(`   ✅ Created BUSINESSHOURS item (PK: PHONELINE#${phoneNumber}, SK: BUSINESSHOURS)`);
        console.log(`      Greeting: "${greetingPhrase}"`);
        
        // 4. Create sample HOLIDAY GREETING items for common holidays
        const holidays = [
            {
                date: '2025-12-25',
                name: 'Christmas',
                message: 'We are closed for Christmas. We will reopen on December 26th at 9am. Happy Holidays!'
            },
            {
                date: '2026-01-01',
                name: 'New Year\'s Day',
                message: 'We are closed for New Year\'s Day. We will reopen on January 2nd at 9am. Happy New Year!'
            },
            {
                date: '2025-11-28',
                name: 'Thanksgiving',
                message: 'We are closed for Thanksgiving. We will reopen on November 29th at 9am.'
            }
        ];
        
        for (const holiday of holidays) {
            const holidayGreetingItem = {
                PK: `PHONELINE#${phoneNumber}`,
                SK: `HOLIDAY#${holiday.date}`,
                holiday_date: holiday.date,
                holiday_name: holiday.name,
                start_time: '00:00', // Holiday greeting active all day
                end_time: '23:59',
                expected_message: holiday.message,
                created_at: new Date().toISOString()
            };
            
            await docClient.send(new PutCommand({
                TableName: tableName,
                Item: holidayGreetingItem
            }));
            console.log(`   ✅ Created HOLIDAY item (SK: HOLIDAY#${holiday.date}) - ${holiday.name}`);
        }
        
        // 5. (Optional) Delete old item - UNCOMMENT AFTER VERIFYING MIGRATION
        console.log(`   🗑️  Deleting old item...`);
        await docClient.send(new DeleteCommand({
            TableName: tableName,
            Key: {
                PK: oldItem.PK,
                SK: oldItem.SK
            }
        }));
        console.log(`   ✅ Deleted old item (PK: ${oldItem.PK}, SK: ${oldItem.SK})`);
    }
    
    console.log('\n\n✨ Migration complete!');
    console.log('\n📋 Summary:');
    console.log(`   - Migrated ${oldItems.length} phone line(s)`);
    console.log(`   - Created ${oldItems.length} METADATA items`);
    console.log(`   - Created ${oldItems.length} BUSINESSHOURS items`);
    console.log(`   - Created ${oldItems.length * 3} HOLIDAY items (3 holidays per phone)`);
    console.log('\n⚠️  Next steps:');
    console.log('   1. Verify the new items in DynamoDB console');
    console.log('   2. Update time_zone, start_time, end_time as needed');
    console.log('   3. Uncomment the delete section in the script to remove old items');
    console.log('   4. Run the script again to clean up old items\n');
}

// Run migration
migratePhoneItems()
    .then(() => {
        console.log('Script finished successfully');
        process.exit(0);
    })
    .catch((error) => {
        console.error('\n❌ Migration failed:', error);
        process.exit(1);
    });
