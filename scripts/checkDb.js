import mongoose from 'mongoose';
import dotenv from 'dotenv';
import dns from 'dns';

dns.setServers(['8.8.8.8', '1.1.1.1']);
dotenv.config();

async function check() {
    await mongoose.connect(process.env.MONGODB_URI, {
        dbName: 'chat-app'
    });
    const dbName = mongoose.connection.name;
    console.log('Current DB Name:', dbName);
    const collections = await mongoose.connection.db.listCollections().toArray();
    console.log('Collections:', collections.map(c => c.name));

    const User = mongoose.connection.db.collection('users');
    const usersWithLocked = await User.countDocuments({ lockedChats: { $exists: true, $not: { $size: 0 } } });
    const usersWithCleared = await User.countDocuments({ clearedChats: { $exists: true, $not: { $size: 0 } } });
    const usersWithHidden = await User.countDocuments({ hiddenChats: { $exists: true, $not: { $size: 0 } } });

    console.log('Users with non-empty lockedChats:', usersWithLocked);
    console.log('Users with non-empty clearedChats:', usersWithCleared);
    console.log('Users with non-empty hiddenChats:', usersWithHidden);

    // Also check if any chatsettings collection exists
    const chatSettingsCol = collections.find(c => c.name.toLowerCase().includes('setting'));
    if (chatSettingsCol) {
        console.log('Found setting collection:', chatSettingsCol.name);
        const docs = await mongoose.connection.db.collection(chatSettingsCol.name).find({}).toArray();
        console.log('Docs in setting collection:', docs.length);
    } else {
        console.log('No chatsettings collection found in database');
    }

    const totalUsers = await User.countDocuments();
    console.log('Total users:', totalUsers);

    await mongoose.disconnect();
}
check().catch(console.error);
